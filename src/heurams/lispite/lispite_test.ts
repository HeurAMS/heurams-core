/**
 * Lisp 解释器测试
 * 覆盖读取器、求值器、标准库、错误诊断与宿主互操作
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import {
  createNativeProcedure,
  displayValue,
  formatValue,
  isTruthy,
  Lispite,
  LispiteError,
  LispiteSyntaxError,
  type LispiteValue,
  parse,
  parseNumber,
  parseProgram,
  runLispite,
  tokenize,
} from "./index.ts";

/** 用全新解释器求值并渲染结果 */
function render(
  source: string,
  bindings: Record<string, LispiteValue> = {},
): string {
  return formatValue(runLispite(source, bindings));
}

/** 用全新解释器求值并返回结果 */
function lisp(
  source: string,
  bindings: Record<string, LispiteValue> = {},
): LispiteValue {
  return runLispite(source, bindings);
}

Deno.test("读取器: 字面量、符号与注释", () => {
  const forms = parseProgram(`
    ; 行注释
    42 -3.5 1e3 "文本\\n" foo #t #f
  `);
  assertEquals(forms.length, 7);
  assertEquals(forms[0], 42);
  assertEquals(forms[1], -3.5);
  assertEquals(forms[2], 1000);
  assertEquals(forms[3], "文本\n");
  assertEquals(formatValue(forms[4]), "foo");
  assertEquals(forms[5], true);
  assertEquals(forms[6], false);
  assertEquals(parseNumber("12"), 12);
  assertEquals(parseNumber("abc"), null);
});

Deno.test("读取器: 嵌套表与引用语法糖", () => {
  assertEquals(render("'(1 (2 3))"), "(1 (2 3))");
  assertEquals(render("(quote (1 2))"), "(1 2)");
  assertEquals(render("'(a . b)"), "(a . b)");
  assertEquals(
    formatValue(parse("`(a ,b ,@c)")),
    "(quasiquote (a (unquote b) (unquote-splicing c)))",
  );
  assertEquals(render("()"), "()");
  assert(Array.isArray(tokenize("(a)")));
});

Deno.test("读取器: 语法错误携带位置与结构化 code", () => {
  const missing = assertThrows(() => parse("(1 2"), LispiteSyntaxError);
  assertEquals(missing.line, 1);
  assertEquals(missing.column, 1);
  assertEquals(missing.code, "unexpected-eof");

  const extra = assertThrows(() => parse("1)"), LispiteSyntaxError);
  assertEquals(extra.column, 2);
  assertEquals(extra.code, "unexpected-close");

  const unterminated = assertThrows(() => parse('"abc'), LispiteSyntaxError);
  assertEquals(unterminated.column, 1);
  assertEquals(unterminated.code, "unterminated-string");

  const empty = assertThrows(() => parse(""), LispiteSyntaxError);
  assertEquals(empty.code, "empty-source");

  const multiple = assertThrows(() => parse("1 2"), LispiteSyntaxError);
  assertEquals(multiple.code, "multiple-expressions");

  const invalidEscape = assertThrows(() => parse('"\\q"'), LispiteSyntaxError);
  assertEquals(invalidEscape.code, "invalid-escape");
});

Deno.test("算术与数值过程", () => {
  assertEquals(lisp("(+ 1 2 3)"), 6);
  assertEquals(lisp("(+)"), 0);
  assertEquals(lisp("(*)"), 1);
  assertEquals(lisp("(- 5)"), -5);
  assertEquals(lisp("(- 10 3 2)"), 5);
  assertEquals(lisp("(/ 8 2 2)"), 2);
  assertEquals(lisp("(/ 4)"), 0.25);
  assertEquals(lisp("(modulo -1 3)"), 2);
  assertEquals(lisp("(remainder -1 3)"), -1);
  assertEquals(lisp("(abs -3)"), 3);
  assertEquals(lisp("(min 3 1 2)"), 1);
  assertEquals(lisp("(max 3 1 2)"), 3);
  assertEquals(lisp("(floor 2.7)"), 2);
  assertEquals(lisp("(ceiling 2.1)"), 3);
  assertEquals(lisp("(round 2.5)"), 3);
  assertEquals(lisp("(truncate -2.7)"), -2);
  assertEquals(lisp("(expt 2 10)"), 1024);
  assertEquals(lisp("(sqrt 9)"), 3);
  assertThrows(() => lisp("(/ 1 0)"), LispiteError);
  assertThrows(() => lisp('(+ 1 "a")'), LispiteError);
});

Deno.test("比较、相等与逻辑", () => {
  assertEquals(lisp("(= 1 1 1)"), true);
  assertEquals(lisp('(= "a" "a")'), true);
  assertEquals(lisp("(< 1 2 3)"), true);
  assertEquals(lisp("(> 1 2)"), false);
  assertEquals(lisp("(>= 3 3 2)"), true);
  assertEquals(lisp("(equal? '(1 2) (list 1 2))"), true);
  assertEquals(lisp("(equal? '(1 2) '(2 1))"), false);
  assertEquals(lisp("(not ())"), true);
  assertEquals(lisp("(not 0)"), false);
  assertEquals(lisp("(and 1 2 3)"), 3);
  assertEquals(lisp("(or #f 2)"), 2);
  assertEquals(lisp("(and)"), true);
  assertEquals(lisp("(or)"), false);
  // 短路: 后续表达式不应求值
  assertEquals(render('(and #f (error "不应求值"))'), "#f");
  assertEquals(render('(or 1 (error "不应求值"))'), "1");
});

Deno.test("条件形式: if / cond / when / unless", () => {
  assertEquals(lisp("(if #t 1 2)"), 1);
  assertEquals(render("(if #f 1)"), "()");
  assertEquals(render("(if () 'yes 'no)"), "no");
  assertEquals(render("(cond ((= 1 2) 'a) ((= 1 1) 'b) (else 'c))"), "b");
  assertEquals(render("(cond (#f 'a))"), "()");
  assertEquals(render("(cond (42))"), "42");
  assertEquals(lisp("(when #t 1 2)"), 2);
  assertEquals(render("(when () 'x)"), "()");
  assertEquals(render("(unless () 'x)"), "x");
  assertEquals(render("(unless #t 'x)"), "()");
});

Deno.test("定义与作用域: define / set! / let / let* / lambda", () => {
  assertEquals(lisp("(define x 10) (+ x 1)"), 11);
  assertEquals(lisp("(begin (define x 1) (set! x 5) x)"), 5);
  assertThrows(() => lisp("(set! 未绑定 1)"), LispiteError);
  assertEquals(lisp("(let ((a 1) (b 2)) (+ a b))"), 3);
  // let 为并行绑定: 初值看不到同一层的新绑定
  assertThrows(() => lisp("(let ((a 1) (b a)) b)"), LispiteError);
  assertEquals(lisp("(let* ((a 1) (b (+ a 1))) b)"), 2);
  assertEquals(lisp("((lambda (x y) (+ x y)) 3 4)"), 7);
  assertThrows(() => lisp("((lambda (x) x))"), LispiteError);
  assertThrows(() => lisp("((lambda (x) x) 1 2)"), LispiteError);
});

Deno.test("闭包与剩余参数", () => {
  assertEquals(
    lisp(`
      (define (adder n) (lambda (x) (+ x n)))
      ((adder 3) 4)
    `),
    7,
  );
  assertEquals(
    lisp(`
      (define counter 0)
      (define (bump) (set! counter (+ counter 1)))
      (bump)
      (bump)
      counter
    `),
    2,
  );
  assertEquals(render("(define (sum . xs) (reduce + 0 xs)) (sum 1 2 3)"), "6");
  assertEquals(
    render("(define (head-tail a . rest) (list a rest)) (head-tail 1 2 3)"),
    "(1 (2 3))",
  );
  assertEquals(
    render("(define (head-tail a . rest) (list a rest)) (head-tail 1)"),
    "(1 ())",
  );
});

Deno.test("参数列表格式: 重名 / 点号后多余符号等被拒", () => {
  // 普通参数重名
  assertThrows(() => lisp("(lambda (a a) a)"), LispiteError);
  // 剩余参数与前面的参数重名 (旧实现静默接受, rest 会覆盖同名参数)
  assertThrows(() => lisp("(lambda (a . a) a)"), LispiteError);
  assertThrows(() => lisp("(define (f a . a) a) f"), LispiteError);
  // 点号后缺符号 / 多于一个符号 / 不是符号
  assertThrows(() => lisp("(lambda (a .) a)"), LispiteError);
  assertThrows(() => lisp("(lambda (a . b c) a)"), LispiteError);
  assertThrows(() => lisp("(lambda (a . 1) a)"), LispiteError);
  // 合法形态: 零定参 + 剩余参数 / 普通参数 + 剩余参数
  assertEquals(render("(define (sum . xs) (reduce + 0 xs)) (sum 1 2 3)"), "6");
  assertEquals(
    render("((lambda (a . rest) (list a rest)) 1 2 3)"),
    "(1 (2 3))",
  );
});

Deno.test("递归与尾调用优化", () => {
  assertEquals(
    lisp(`
      (define (fact n) (if (= n 0) 1 (* n (fact (- n 1)))))
      (fact 10)
    `),
    3628800,
  );
  assertEquals(
    lisp(`
      (define (even? n) (if (= n 0) #t (odd? (- n 1))))
      (define (odd? n) (if (= n 0) #f (even? (- n 1))))
      (even? 100000)
    `),
    true,
  );
  // 深尾递归不会耗尽调用栈
  assertEquals(
    lisp(`
      (define (loop n acc) (if (= n 0) acc (loop (- n 1) (+ acc 1))))
      (loop 200000 0)
    `),
    200000,
  );
});

Deno.test("表操作与高阶过程", () => {
  assertEquals(render("(list 1 2 3)"), "(1 2 3)");
  assertEquals(lisp("(car '(1 2))"), 1);
  assertEquals(render("(cdr '(1 2 3))"), "(2 3)");
  assertEquals(render("(cons 0 '(1))"), "(0 1)");
  assertEquals(lisp("(cadr '(1 2 3))"), 2);
  assertEquals(lisp("(caddr '(1 2 3))"), 3);
  assertEquals(lisp("(length '(1 2 3))"), 3);
  assertEquals(render("(append '(1) '(2 3))"), "(1 2 3)");
  assertEquals(render("(reverse '(1 2 3))"), "(3 2 1)");
  assertEquals(render("(list-ref '(a b c) 1)"), "b");
  assertEquals(lisp("(member? 2 '(1 2 3))"), true);
  assertEquals(lisp("(null? '())"), true);
  assertEquals(lisp("(list? '(1))"), true);
  assertEquals(lisp("(procedure? car)"), true);
  assertThrows(() => lisp("(car '())"), LispiteError);
  assertThrows(() => lisp("(list-ref '(1) 5)"), LispiteError);

  assertEquals(render("(map (lambda (x) (* x x)) '(1 2 3))"), "(1 4 9)");
  assertEquals(render("(map + '(1 2 3) '(10 20 30))"), "(11 22 33)");
  assertEquals(
    render("(define (even? n) (= 0 (modulo n 2))) (filter even? (range 1 7))"),
    "(2 4 6)",
  );
  assertEquals(lisp("(reduce + 0 '(1 2 3 4))"), 10);
  assertEquals(lisp("(apply + 1 '(2 3))"), 6);
  assertEquals(render("(range 3)"), "(0 1 2)");
  assertEquals(render("(range 1 5 2)"), "(1 3)");
  assertEquals(render("(range 3 0 -1)"), "(3 2 1)");
  assertThrows(() => lisp("(range 0 3 0)"), LispiteError);
  assertThrows(() => lisp("(map 1 '(1))"), LispiteError);
});

Deno.test("字符串过程", () => {
  assertEquals(lisp('(string-append "a" "b" "c")'), "abc");
  assertEquals(lisp('(string-length "abc")'), 3);
  assertEquals(lisp('(substring "abcdef" 1 3)'), "bc");
  assertEquals(render('(string-split "a/b/c" "/")'), '("a" "b" "c")');
  assertEquals(lisp('(string-join \'("a" "b") "-")'), "a-b");
  assertEquals(lisp('(string-upcase "ab")'), "AB");
  assertEquals(lisp('(string-downcase "AB")'), "ab");
  assertEquals(lisp('(string-replace "a/b" "/" "")'), "ab");
  assertEquals(lisp('(string-trim "  x  ")'), "x");
  assertEquals(lisp('(string-contains? "abc" "b")'), true);
  assertEquals(lisp('(string->number "12.5")'), 12.5);
  assertEquals(lisp('(string->number "abc")'), false);
  assertEquals(lisp("(number->string 12)"), "12");
  assertThrows(() => lisp('(string-append "a" 1)'), LispiteError);
  assertThrows(() => lisp('(substring "abc" 2 1)'), LispiteError);
});

Deno.test("字符串: 统一按 Unicode code point 计数 / 截取 / 拆分", () => {
  // astral 字符 (emoji / 音乐符号 U+1D11E) 在 UTF-16 里占 2 个 code unit,
  // 但按 code point 只算 1 个
  assertEquals(lisp('(string-length "abc")'), 3);
  assertEquals(lisp('(string-length "🎉")'), 1);
  assertEquals(lisp('(string-length "a🎉b")'), 3);
  assertEquals(lisp('(string-length "𝄞")'), 1);

  // substring 索引按 code point: 不会截出半个代理对
  assertEquals(lisp('(substring "a🎉b" 1 2)'), "🎉");
  assertEquals(lisp('(substring "🎉🎉" 1)'), "🎉");
  assertEquals(lisp('(substring "𝄞x" 0 1)'), "𝄞");
  // 错误消息里的长度也按 code point 报告
  const error = assertThrows(
    () => lisp('(substring "🎉" 0 2)'),
    LispiteError,
  );
  assert(error.message.includes("code point"));
  assert(error.message.includes("长度 1"));

  // 空分隔符按 code point 拆分: astral 字符整体保留
  assertEquals(render('(string-split "a🎉b" "")'), '("a" "🎉" "b")');
  assertEquals(render('(string-split "🎉" "")'), '("🎉")');
  assertEquals(render('(string-split "𝄞𝄞" "")'), '("𝄞" "𝄞")');

  // 大小写映射可能改变 code point 数: ß → SS (文档化的 size 变化)
  assertEquals(lisp('(string-upcase "ß")'), "SS");
  assertEquals(lisp('(string-length (string-upcase "ß"))'), 2);
  assertEquals(lisp('(string-downcase "ẞ")'), "ß");
});

Deno.test("字典过程与 HeurAMS 数据互操作", () => {
  const payload = {
    content: "临安/春雨/初霁/",
    tts_text: 'eval:payload["content"].replace("/", "")',
    keyword_note: { "霁": "雨后转晴" },
  };
  const bindings = { payload };

  // 模板改写为 Lisp 表达式
  assertEquals(
    lisp('(string-replace (get payload "content") "/" "")', bindings),
    "临安春雨初霁",
  );
  assertEquals(lisp("(get payload 'content)", bindings), "临安/春雨/初霁/");
  assertEquals(lisp("(get payload 'missing)", bindings), lisp("()"));
  assertEquals(lisp('(get payload "missing" "默认")', bindings), "默认");
  assertEquals(lisp("(has-key? payload 'content)", bindings), true);
  assertEquals(lisp("(has-key? payload 'missing)", bindings), false);
  assertEquals(lisp("(keys payload)", bindings), [
    "content",
    "tts_text",
    "keyword_note",
  ]);
  assertEquals(
    lisp('(get (get payload "keyword_note") "霁")', bindings),
    "雨后转晴",
  );
  assertEquals(render('(dict \'a 1 "b" 2)'), "{a: 1, b: 2}");
  assertThrows(() => lisp("(dict 'a)"), LispiteError);

  // assoc 返回新字典, 不修改原数据
  const updated = lisp("(assoc payload 'extra 1)", bindings) as Record<
    string,
    LispiteValue
  >;
  assertEquals(updated["extra"], 1);
  assertEquals(Object.keys(payload).length, 3);
});

Deno.test("quasiquote 模板", () => {
  assertEquals(render("`(1 ,(+ 1 1) 3)"), "(1 2 3)");
  assertEquals(render("`(1 ,@(list 2 3) 4)"), "(1 2 3 4)");
  assertEquals(render("`(a ,(list 1 2))"), "(a (1 2))");
  assertEquals(
    render("(define n 5) `(n = ,n)"),
    "(n = 5)",
  );
  assertThrows(() => lisp("(unquote 1)"), LispiteError);
  assertThrows(() => lisp("`(1 ,@2)"), LispiteError);
});

Deno.test("错误诊断", () => {
  const unbound = assertThrows(() => lisp("foo"), LispiteError);
  assert(unbound.message.includes("未绑定的变量"));

  assertThrows(() => lisp("(1 2)"), LispiteError);
  assertThrows(() => lisp("(quote 1 2)"), LispiteError);
  assertThrows(() => lisp("(define)"), LispiteError);
  assertThrows(() => lisp("(let (a) a)"), LispiteError);

  const custom = assertThrows(
    () => lisp('(error "自定义错误" 1)'),
    LispiteError,
  );
  assertEquals(custom.message, "自定义错误 1");
});

Deno.test("解释器实例与宿主调用", () => {
  const lispite = new Lispite({ payload: { content: "abc" } });

  // 多表达式依次求值, 返回最后一个结果
  assertEquals(lispite.run("(define x 1) (define y 2) (+ x y)"), 3);
  assertEquals(lispite.globalEnvironment.has("x"), true);

  // 复用全局环境: 定义在后续解释中可见
  assertEquals(lispite.run("(+ x 10)"), 11);

  // 解析与求值分离
  const expression = lispite.parse("(* 6 7)");
  assertEquals(lispite.evaluate(expression), 42);
  assertEquals(lispite.run(""), lisp("()"));

  // 宿主注册 JS 函数
  lispite.define(
    "host-double",
    createNativeProcedure(
      "host-double",
      1,
      1,
      (args) => (args[0] as number) * 2,
    ),
  );
  assertEquals(lispite.run("(host-double 21)"), 42);
  assertThrows(
    () => lispite.run("(host-double)"),
    LispiteError,
  );

  // 宿主回调进入 Lisp
  const add = lispite.run("(lambda (a b) (+ a b))");
  assertEquals(lispite.apply(add, [2, 3]), 5);
  assertThrows(() => lispite.apply(1, []), LispiteError);
});

Deno.test("Lispite.reset: 清空用户定义，重新安装只读内置过程并保留构造绑定", () => {
  const lispite = new Lispite({ payload: { content: "abc" } });

  assertEquals(lispite.run("(define helper 41) helper"), 41);
  // 内建是只读绑定: set! 被拒, 不会像旧实现那样改写 car
  const rejected = assertThrows(
    () => lispite.run("(set! car 1)"),
    LispiteError,
  );
  assert(rejected.message.includes("只读"));
  assertEquals(lispite.run("(car (list 1 2))"), 1);
  lispite.define("host-value", 7);

  lispite.reset();

  // 用户 define / 宿主 define 都消失
  assertThrows(() => lispite.run("helper"), LispiteError);
  assertThrows(() => lispite.run("host-value"), LispiteError);
  // 内置过程仍可用；构造时的宿主绑定重新安装
  assertEquals(lispite.run("(car (list 1 2))"), 1);
  assertEquals(lispite.run('(get payload "content")'), "abc");

  // 重置后仍可正常使用并再次定义
  assertEquals(lispite.run("(define again 1) (+ again 1)"), 2);
});

Deno.test("只读绑定: set! / 同作用域 define 不能改写内置, 局部作用域可遮蔽", () => {
  const lispite = new Lispite();

  const setCar = assertThrows(() => lispite.run("(set! car 1)"), LispiteError);
  assert(setCar.message.includes("只读绑定"));
  const setPi = assertThrows(() => lispite.run("(set! pi 3)"), LispiteError);
  assert(setPi.message.includes("只读绑定"));
  // 同作用域 define 覆盖内置同样被拒 (否则等于变相改写内建)
  assertThrows(() => lispite.run("(define car 1)"), LispiteError);
  assertThrows(() => lispite.run("(define true #f)"), LispiteError);

  // 内置过程 / 常量保持原值
  assertEquals(lispite.run("(car (list 1 2))"), 1);
  assertEquals(lispite.run("(procedure? car)"), true);
  assertEquals(lispite.run("pi"), Math.PI);
  assertEquals(lispite.run("true"), true);

  // let / 闭包参数 / 过程体内的 define 在子作用域局部遮蔽, 允许
  assertEquals(lispite.run("(let ((car 42)) car)"), 42);
  assertEquals(lispite.run("((lambda (car) car) 7)"), 7);
  assertEquals(lispite.run("((lambda () (define car 9) car))"), 9);
  // 局部遮蔽不污染外层
  assertEquals(lispite.run("(procedure? car)"), true);
});

Deno.test("runIsolated: 一次性环境, define/set! 不泄漏也不改持久环境", () => {
  const lispite = new Lispite({ host: 1 });
  // 构造时的宿主绑定 + 本次 bindings 在一次性环境里可见 (本次优先)
  assertEquals(lispite.runIsolated("(+ host extra)", { extra: 2 }), 3);
  assertEquals(lispite.runIsolated("host"), 1);

  assertEquals(
    lispite.runIsolated("(begin (define leaked 41) (set! leaked 42) leaked)"),
    42,
  );
  // 下一次一次性环境看不到上一次的 define
  assertThrows(() => lispite.runIsolated("leaked"), LispiteError);
  // 持久环境也完全没有被写入
  assertThrows(() => lispite.run("leaked"), LispiteError);

  // 持久环境的 define 不会进入一次性环境 (隔离是双向的)
  lispite.define("persistent", 5);
  assertEquals(lispite.run("persistent"), 5);
  assertThrows(() => lispite.runIsolated("persistent"), LispiteError);

  // 一次性环境里的内置过程仍是只读的, 且拒绝后不影响后续求值
  const rejected = assertThrows(
    () => lispite.runIsolated("(set! car 1)"),
    LispiteError,
  );
  assert(rejected.message.includes("只读绑定"));
  assertEquals(lispite.runIsolated("(car (list 1 2))"), 1);

  // 与 run 一样: 空源码返回空表
  assertEquals(formatValue(lispite.runIsolated("")), "()");
});

Deno.test("渲染与真假判定", () => {
  assertEquals(formatValue(lisp("'foo")), "foo");
  assertEquals(formatValue(lisp('"a"')), '"a"');
  assertEquals(displayValue(lisp('"a"')), "a");
  assertEquals(formatValue(lisp("'()")), "()");
  assertEquals(formatValue(lisp("(lambda (x) x)")).startsWith("#<闭包"), true);
  assertEquals(formatValue(lisp("car")), "#<过程 car>");
  // println 输出到标准流并返回空表
  assertEquals(formatValue(lisp('(println "文本")')), "()");

  assertEquals(isTruthy(lisp("#f")), false);
  assertEquals(isTruthy(lisp("'()")), false);
  assertEquals(isTruthy(lisp("0")), true);
  assertEquals(isTruthy(lisp('""')), true);
});
