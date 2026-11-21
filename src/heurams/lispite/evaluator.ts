/**
 * 求值器 (Evaluator)
 * 此模块实现 Lispite Lisp 的求值核心: 特殊形式、过程调用与尾调用优化
 *
 * 特殊形式: quote / quasiquote / unquote / unquote-splicing / if / cond / when /
 * unless / define / set! / lambda / let / let* / begin / and / or
 *
 * 尾调用优化: `if` / `cond` / `when` / `begin` / `and` / `or` / `let` / `let*` 与过程体
 * 的最后一个表达式都在尾位置, 求值主循环以循环而非递归处理, 因此自递归与互递归
 * 不会耗尽 JS 调用栈.
 *
 * 执行预算: 求值主循环每走一步都会调用 `chargeStep()`, 宿主可借助 budget.ts 的
 * `withBudget` 给一次求值加上步数 / 墙钟 / 分配字节上限, 避免尾递归死循环卡死进程
 * 或一次分配过多内存. 预算帧是栈式的, 嵌套求值 (宿主原语里再次求值) 同时计入并检查
 * 所有外层预算.
 * @module
 */

import { chargeStep } from "./budget.ts";
import { installBuiltins } from "./builtins.ts";
import { Environment } from "./environment.ts";
import { LispiteError } from "./errors.ts";
import {
  type Closure,
  formatValue,
  type InterpreterContext,
  isList,
  isProcedure,
  isSymbol,
  isTruthy,
  LispiteSymbol,
  type LispiteValue,
  NIL,
} from "./values.ts";

/** 尾调用标记: 特殊形式把尾位置交还给求值主循环 */
class TailCall {
  constructor(
    readonly expression: LispiteValue,
    readonly environment: Environment,
  ) {}
}

type SpecialForm = (
  form: LispiteValue[],
  environment: Environment,
) => LispiteValue | TailCall;

const context: InterpreterContext = {
  apply: (procedure, args) => applyProcedure(procedure, args),
};

/**
 * 创建含标准库的全局环境
 *
 * @param bindings 额外的宿主绑定 (可直接使用 JS 数组/对象/数字/字符串)
 * @returns 全局环境
 */
export function createGlobalEnvironment(
  bindings: Record<string, LispiteValue> = {},
): Environment {
  const environment = new Environment();
  installBuiltins(environment);
  for (const [name, value] of Object.entries(bindings)) {
    environment.define(name, value);
  }
  return environment;
}

/**
 * 调用过程
 *
 * @param procedure 过程
 * @param args 实参列表
 * @returns 调用结果
 * @throws 被调用者不是过程或实参个数不符时抛出 LispiteError
 */
export function applyProcedure(
  procedure: LispiteValue,
  args: readonly LispiteValue[],
): LispiteValue {
  if (!isProcedure(procedure)) {
    throw new LispiteError(`不是过程, 无法调用: ${formatValue(procedure)}`);
  }
  if (procedure.kind === "native") {
    checkArity(
      procedure.name,
      args.length,
      procedure.minArgs,
      procedure.maxArgs,
    );
    return procedure.implementation(args, context);
  }
  return evaluateBody(procedure.body, bindClosure(procedure, args));
}

/**
 * 依次求值若干表达式, 返回最后一个的结果
 *
 * @param forms 表达式列表
 * @param environment 求值环境
 * @returns 最后一个表达式的值, 列表为空时返回空表
 */
export function evaluateBody(
  forms: readonly LispiteValue[],
  environment: Environment,
): LispiteValue {
  let result: LispiteValue = NIL;
  for (const form of forms) {
    result = evaluate(form, environment);
  }
  return result;
}

/**
 * 求值单个表达式
 *
 * @param expression 表达式
 * @param environment 求值环境
 * @returns 求值结果
 */
export function evaluate(
  expression: LispiteValue,
  environment: Environment,
): LispiteValue {
  let expr = expression;
  let env = environment;

  while (true) {
    chargeStep();
    if (isSymbol(expr)) {
      return env.lookup(expr.name);
    }
    if (!isList(expr)) {
      return expr;
    }
    if (expr.length === 0) {
      // 空表自求值为 () (同时是假值与"无值"结果)
      return NIL;
    }

    const head = expr[0];
    if (isSymbol(head)) {
      const special = SPECIAL_FORMS.get(head.name);
      if (special !== undefined) {
        const outcome = special(expr, env);
        if (outcome instanceof TailCall) {
          expr = outcome.expression;
          env = outcome.environment;
          continue;
        }
        return outcome;
      }
    }

    const procedure = evaluate(head, env);
    const args = expr.slice(1).map((argument) => evaluate(argument, env));

    if (isProcedure(procedure) && procedure.kind === "closure") {
      // 过程体的最后一个表达式处于尾位置, 交由主循环处理
      const closureEnv = bindClosure(procedure, args);
      const body = procedure.body;
      if (body.length === 0) return NIL;
      for (let index = 0; index < body.length - 1; index += 1) {
        evaluate(body[index], closureEnv);
      }
      expr = body[body.length - 1];
      env = closureEnv;
      continue;
    }

    return applyProcedure(procedure, args);
  }
}

/** 校验参数个数 */
function checkArity(
  name: string,
  count: number,
  min: number,
  max: number,
): void {
  if (count >= min && count <= max) return;
  let expected: string;
  if (max === Number.POSITIVE_INFINITY) expected = `至少 ${min} 个`;
  else if (min === max) expected = `恰好 ${min} 个`;
  else expected = `${min} 至 ${max} 个`;
  throw new LispiteError(`${name} 需要${expected}参数, 收到 ${count} 个`);
}

/** 构造闭包 */
function makeClosure(
  name: string | null,
  parameterForm: LispiteValue,
  body: readonly LispiteValue[],
  environment: Environment,
): Closure {
  if (!isList(parameterForm)) {
    throw new LispiteError(
      `参数列表应为表, 收到: ${formatValue(parameterForm)}`,
    );
  }
  const { params, restParam } = parseParameters(parameterForm);
  return { kind: "closure", name, params, restParam, body, env: environment };
}

/**
 * 解析参数列表, 支持 `(a b . rest)` 形式的剩余参数
 *
 * 拒绝以下写法 (均为静默歧义或非法形态):
 * - 普通参数重名: `(a a)`;
 * - 剩余参数与前面的参数重名: `(a . a)` (旧实现静默接受, 参数值会被 rest 覆盖);
 * - 点号后缺符号 / 多于一个符号: `(a .)` / `(a . b c)`;
 * - 点号后不是符号: `(a . 1)`.
 *
 * `(define (f . rest) ...)` 这种"零定参 + 剩余参数"是合法写法, 继续支持.
 */
function parseParameters(
  forms: LispiteValue[],
): { params: string[]; restParam: string | null } {
  const params: string[] = [];
  let restParam: string | null = null;
  for (let index = 0; index < forms.length; index += 1) {
    const form = forms[index];
    if (isSymbol(form) && form.name === ".") {
      const rest = forms[index + 1];
      if (
        index + 1 !== forms.length - 1 || !isSymbol(rest) || rest.name === "."
      ) {
        throw new LispiteError(
          "参数列表格式错误: `.` 之后必须且只能跟随一个符号",
        );
      }
      if (params.includes(rest.name)) {
        throw new LispiteError(`参数名重复: ${rest.name}`);
      }
      restParam = rest.name;
      break;
    }
    if (!isSymbol(form)) {
      throw new LispiteError(`参数名应为符号, 收到: ${formatValue(form)}`);
    }
    if (params.includes(form.name)) {
      throw new LispiteError(`参数名重复: ${form.name}`);
    }
    params.push(form.name);
  }
  return { params, restParam };
}

/** 为过程调用绑定参数, 返回过程体应当求值的作用域 */
function bindClosure(
  closure: Closure,
  args: readonly LispiteValue[],
): Environment {
  const name = closure.name ?? "lambda";
  if (closure.restParam === null) {
    checkArity(name, args.length, closure.params.length, closure.params.length);
  } else if (args.length < closure.params.length) {
    throw new LispiteError(
      `${name} 需要至少 ${closure.params.length} 个参数, 收到 ${args.length} 个`,
    );
  }
  const environment = closure.env.child();
  closure.params.forEach((parameter, index) =>
    environment.define(parameter, args[index])
  );
  if (closure.restParam !== null) {
    environment.define(closure.restParam, args.slice(closure.params.length));
  }
  return environment;
}

/** 校验特殊形式的实参个数 */
function checkSpecialArity(
  name: string,
  form: readonly LispiteValue[],
  min: number,
  max: number,
): void {
  checkArity(name, form.length - 1, min, max);
}

/** 把若干表达式作为尾部求值 (除最后一个外都立即求值) */
function tailBody(
  forms: readonly LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  if (forms.length === 0) return NIL;
  for (let index = 0; index < forms.length - 1; index += 1) {
    evaluate(forms[index], environment);
  }
  return new TailCall(forms[forms.length - 1], environment);
}

/** 读取 let / let* 的绑定列表 */
function readBindings(
  name: string,
  form: LispiteValue,
): [string, LispiteValue][] {
  if (!isList(form)) {
    throw new LispiteError(
      `${name} 的绑定列表应为表, 收到: ${formatValue(form)}`,
    );
  }
  return form.map((binding) => {
    if (!isList(binding) || binding.length !== 2 || !isSymbol(binding[0])) {
      throw new LispiteError(
        `${name} 的绑定格式应为 (名字 表达式), 收到: ${formatValue(binding)}`,
      );
    }
    return [binding[0].name, binding[1]] as [string, LispiteValue];
  });
}

// ------------------------------ 特殊形式 ------------------------------

function quoteForm(form: LispiteValue[]): LispiteValue {
  checkSpecialArity("quote", form, 1, 1);
  return form[1];
}

function quasiquoteForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue {
  checkSpecialArity("quasiquote", form, 1, 1);
  return expandQuasiquote(form[1], environment, 1);
}

function unquoteForm(form: LispiteValue[]): never {
  throw new LispiteError(
    `${(form[0] as LispiteSymbol).name} 只能出现在 quasiquote 内部`,
  );
}

function ifForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  checkSpecialArity("if", form, 2, 3);
  if (isTruthy(evaluate(form[1], environment))) {
    return new TailCall(form[2], environment);
  }
  if (form.length === 4) {
    return new TailCall(form[3], environment);
  }
  return NIL;
}

function condForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  checkSpecialArity("cond", form, 1, Number.POSITIVE_INFINITY);
  for (const clause of form.slice(1)) {
    if (!isList(clause) || clause.length === 0) {
      throw new LispiteError(`cond 子句格式错误: ${formatValue(clause)}`);
    }
    const test = clause[0];
    if (isSymbol(test) && test.name === "else") {
      return tailBody(clause.slice(1), environment);
    }
    const value = evaluate(test, environment);
    if (isTruthy(value)) {
      return clause.length === 1
        ? value
        : tailBody(clause.slice(1), environment);
    }
  }
  return NIL;
}

function whenForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  checkSpecialArity("when", form, 1, Number.POSITIVE_INFINITY);
  if (isTruthy(evaluate(form[1], environment))) {
    return tailBody(form.slice(2), environment);
  }
  return NIL;
}

function unlessForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  checkSpecialArity("unless", form, 1, Number.POSITIVE_INFINITY);
  if (!isTruthy(evaluate(form[1], environment))) {
    return tailBody(form.slice(2), environment);
  }
  return NIL;
}

function defineForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue {
  checkSpecialArity("define", form, 2, Number.POSITIVE_INFINITY);
  const target = form[1];
  if (isSymbol(target)) {
    if (form.length !== 3) {
      throw new LispiteError("define 的变量定义形式应为 (define 名字 表达式)");
    }
    return environment.define(target.name, evaluate(form[2], environment));
  }
  if (isList(target) && target.length > 0 && isSymbol(target[0])) {
    const name = target[0].name;
    const closure = makeClosure(
      name,
      target.slice(1),
      form.slice(2),
      environment,
    );
    return environment.define(name, closure);
  }
  throw new LispiteError(
    `define 的首个参数应为符号或 (名字 参数...) 形式, 收到: ${
      formatValue(target)
    }`,
  );
}

function setForm(form: LispiteValue[], environment: Environment): LispiteValue {
  checkSpecialArity("set!", form, 2, 2);
  const target = form[1];
  if (!isSymbol(target)) {
    throw new LispiteError(
      `set! 的首个参数应为符号, 收到: ${formatValue(target)}`,
    );
  }
  return environment.assign(target.name, evaluate(form[2], environment));
}

function lambdaForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue {
  checkSpecialArity("lambda", form, 2, Number.POSITIVE_INFINITY);
  return makeClosure(null, form[1], form.slice(2), environment);
}

function letForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  checkSpecialArity("let", form, 2, Number.POSITIVE_INFINITY);
  const bindings = readBindings("let", form[1]);
  // let 为并行绑定: 初值在外部环境求值
  const values = bindings.map(([, initializer]) =>
    evaluate(initializer, environment)
  );
  const scoped = environment.child();
  bindings.forEach(([name], index) => scoped.define(name, values[index]));
  return tailBody(form.slice(2), scoped);
}

function letStarForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  checkSpecialArity("let*", form, 2, Number.POSITIVE_INFINITY);
  const bindings = readBindings("let*", form[1]);
  // let* 为顺序绑定: 初值在逐步扩大的作用域中求值
  const scoped = environment.child();
  for (const [name, initializer] of bindings) {
    scoped.define(name, evaluate(initializer, scoped));
  }
  return tailBody(form.slice(2), scoped);
}

function beginForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  return tailBody(form.slice(1), environment);
}

function andForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  const operands = form.slice(1);
  if (operands.length === 0) return true;
  for (let index = 0; index < operands.length - 1; index += 1) {
    const value = evaluate(operands[index], environment);
    if (!isTruthy(value)) return value;
  }
  return new TailCall(operands[operands.length - 1], environment);
}

function orForm(
  form: LispiteValue[],
  environment: Environment,
): LispiteValue | TailCall {
  const operands = form.slice(1);
  if (operands.length === 0) return false;
  for (let index = 0; index < operands.length - 1; index += 1) {
    const value = evaluate(operands[index], environment);
    if (isTruthy(value)) return value;
  }
  return new TailCall(operands[operands.length - 1], environment);
}

/** 展开 quasiquote 模板 */
function expandQuasiquote(
  template: LispiteValue,
  environment: Environment,
  depth: number,
): LispiteValue {
  if (!isList(template)) {
    return template;
  }
  if (template.length === 2 && isSymbol(template[0])) {
    const keyword = template[0].name;
    if (keyword === "unquote") {
      if (depth === 1) return evaluate(template[1], environment);
      return [
        new LispiteSymbol("unquote"),
        expandQuasiquote(template[1], environment, depth - 1),
      ];
    }
    if (keyword === "quasiquote") {
      return [
        new LispiteSymbol("quasiquote"),
        expandQuasiquote(template[1], environment, depth + 1),
      ];
    }
  }
  const result: LispiteValue[] = [];
  for (const item of template) {
    if (isList(item) && item.length === 2 && isSymbol(item[0])) {
      const keyword = item[0].name;
      if (keyword === "unquote-splicing") {
        if (depth === 1) {
          const spliced = evaluate(item[1], environment);
          if (!isList(spliced)) {
            throw new LispiteError(
              `unquote-splicing 需要表, 收到: ${formatValue(spliced)}`,
            );
          }
          result.push(...spliced);
          continue;
        }
        result.push([
          new LispiteSymbol("unquote-splicing"),
          expandQuasiquote(item[1], environment, depth - 1),
        ]);
        continue;
      }
    }
    result.push(expandQuasiquote(item, environment, depth));
  }
  return result;
}

/** 特殊形式表 */
const SPECIAL_FORMS = new Map<string, SpecialForm>([
  ["quote", quoteForm],
  ["quasiquote", quasiquoteForm],
  ["unquote", unquoteForm],
  ["unquote-splicing", unquoteForm],
  ["if", ifForm],
  ["cond", condForm],
  ["when", whenForm],
  ["unless", unlessForm],
  ["define", defineForm],
  ["set!", setForm],
  ["lambda", lambdaForm],
  ["let", letForm],
  ["let*", letStarForm],
  ["begin", beginForm],
  ["and", andForm],
  ["or", orForm],
]);
