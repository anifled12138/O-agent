import ts from 'typescript';
import type { StaticAuditIssue, StaticAuditReport } from '@harness/protocol';

const messages = {
  'no-child-process': 'Direct access to child_process, worker_threads or cluster is prohibited.',
  'no-direct-fs': 'Direct filesystem access is prohibited. Declare paths and use broker.fs.',
  'no-direct-net': 'Direct network modules are prohibited. Declare hosts and use broker.http.',
  'no-eval': 'Dynamic eval and Function construction are prohibited.',
  'no-process-env': 'Direct process access is prohibited. Use broker.secret for declared secrets.',
  'no-require': 'Module loading with require is prohibited.',
  'no-import-meta': 'Imports, module re-exports and import.meta are prohibited.',
  'no-proto-pollution': 'Constructor access and prototype manipulation are prohibited.',
  'l1-no-fetch': 'L1 pure fragments cannot access the network.',
  'l1-no-nondeterminism': 'L1 pure fragments cannot use clocks or randomness.',
  'l1-no-global': 'L1 pure fragments cannot access the global object.',
  'l1-no-reflection': 'L1 pure fragments cannot use Proxy, Reflect.get or inspect global descriptors.',
  'l1-no-with': 'L1 pure fragments cannot use with statements.',
  'l1-no-wait': 'L1 pure fragments cannot block on Atomics.wait.',
};
type Rule = keyof typeof messages;
const globals = new Set(['globalThis', 'global', 'self', 'window']);
const networkModules = new Set(['net', 'dgram', 'http', 'https', 'http2', 'tls', 'dns']);
const randomMethods = new Set(['randomUUID', 'getRandomValues', 'randomBytes', 'randomInt',
  'randomFill', 'randomFillSync', 'generateKey', 'generateKeySync', 'generateKeyPair', 'generateKeyPairSync']);
const restricted = new Set([...globals, 'this', 'Object', 'Reflect', 'Function', 'Array', 'Error',
  'Promise', 'String', 'Number', 'Boolean', 'RegExp', 'Map', 'Set', 'Math', 'Date', 'Atomics',
  'performance', 'crypto', 'module', 'broker', 'broker.http', 'JSON', 'Proxy']);
const reflection = new Set(['getOwnPropertyDescriptors', 'getPrototypeOf', 'setPrototypeOf',
  'construct', 'apply', 'defineProperty', 'defineProperties']);
// Bound symbolic folding against exponential concatenation. Keep one extra
// character to distinguish exact matches from prefixes of longer identifiers.
const maxPolicyPrefix = Math.max(...[...restricted, ...reflection, ...randomMethods,
  'getOwnPropertyDescriptor', 'node:child_process/', 'node:worker_threads/', 'XMLHttpRequest'].map(key => key.length)) + 1;

// A single in-memory JS file gives us public syntax diagnostics and lexical bindings.
// Never resolve imports, load ambient declarations or read files on behalf of a candidate.
function parse(source: string) {
  const file = ts.createSourceFile('capability.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const program = ts.createProgram([file.fileName], {
    target: ts.ScriptTarget.Latest, allowJs: true, noLib: true, noResolve: true, types: [],
  }, {
    getSourceFile: name => name === file.fileName ? file : undefined,
    fileExists: name => name === file.fileName,
    readFile: () => undefined,
    getDefaultLibFileName: () => '',
    getCurrentDirectory: () => '',
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    writeFile: () => { throw new Error('Static audit cannot emit files'); },
  });
  return { file, program, diagnostic: program.getSyntacticDiagnostics(file)[0] };
}

function staticValues(checker: ts.TypeChecker, file: ts.SourceFile) {
  const assignments = new Map<ts.Symbol, ts.Expression[]>();
  function collect(node: ts.Node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.left)) {
      const symbol = checker.getSymbolAtLocation(node.left);
      if (symbol) {
        const values = assignments.get(symbol) ?? [];
        values.push(node.right);
        assignments.set(symbol, values);
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(file);
  function initializers(node: ts.Identifier) {
    const symbol = checker.getSymbolAtLocation(node);
    if (!symbol) return [];
    const decl = symbol.valueDeclaration;
    const writes = assignments.get(symbol) ?? [];
    return decl && ts.isVariableDeclaration(decl) && decl.initializer ? [decl.initializer, ...writes] : writes;
  }

  // Cache unknowns as well as values, including cycles. Only a short prefix can
  // matter for policy names or module roots, even for exponentially growing strings.
  const strings = new Map<ts.Expression, string | undefined>();
  function evalStaticString(node: ts.Expression): string | undefined {
    if (strings.has(node)) return strings.get(node);
    strings.set(node, undefined);
    const value = fold(node)?.slice(0, maxPolicyPrefix);
    strings.set(node, value);
    return value;
  }

  function fold(node: ts.Expression): string | undefined {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return evalStaticString(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return evalStaticString(node.right);
    }
    if (ts.isIdentifier(node)) {
      const values = initializers(node).map(evalStaticString);
      return values.find(value => ['constructor', 'prototype', '__proto__'].includes(value ?? ''))
        ?? (values.every(value => value === values[0]) ? values[0] : undefined);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evalStaticString(node.left);
      const right = evalStaticString(node.right);
      if (left !== undefined && right !== undefined) return left + right;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'join' && ts.isArrayLiteralExpression(node.expression.expression)) {
      const separator = node.arguments.length ? evalStaticString(node.arguments[0]) : ',';
      if (separator === undefined) return undefined;
      let result = '';
      for (const [i, element] of node.expression.expression.elements.entries()) {
        const value = evalStaticString(element);
        if (value === undefined) return undefined;
        result = (result + (i ? separator : '') + value).slice(0, maxPolicyPrefix);
      }
      return result;
    }
    if (ts.isTemplateExpression(node)) {
      let result = node.head.text;
      for (const span of node.templateSpans) {
        const value = evalStaticString(span.expression);
        if (value === undefined) return undefined;
        result = (result + value + span.literal.text).slice(0, maxPolicyPrefix);
      }
      return result;
    }
  }

  function memberName(node: ts.PropertyAccessExpression | ts.ElementAccessExpression) {
    return ts.isPropertyAccessExpression(node) ? node.name.text : evalStaticString(node.argumentExpression);
  }

  const names = new Map<ts.Expression, string | undefined>();
  function rootName(node: ts.Expression): string | undefined {
    if (names.has(node)) return names.get(node);
    names.set(node, undefined);
    let name: string | undefined;
    if (node.kind === ts.SyntaxKind.ThisKeyword) name = 'this';
    else if (ts.isParenthesizedExpression(node)) name = rootName(node.expression);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      name = rootName(node.right);
    } else if (ts.isIdentifier(node)) {
      const roots = initializers(node).map(rootName);
      name = roots.find(root => restricted.has(root ?? '')) ?? roots[0];
      if (!checker.getSymbolAtLocation(node)?.declarations?.length || node.text === 'broker') name = node.text;
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const owner = rootName(node.expression);
      if (globals.has(owner ?? '')) name = memberName(node);
      if (owner === 'module' && memberName(node) === 'require') name = 'require';
      if (owner === 'broker' && memberName(node) === 'http') name = 'broker.http';
    }
    names.set(node, name);
    return name;
  }

  return { evalStaticString, memberName, rootName };
}

function scan(file: ts.SourceFile, checker: ts.TypeChecker, l1: boolean, offset: number) {
  const { evalStaticString, memberName, rootName } = staticValues(checker, file);
  const issues: StaticAuditIssue[] = [];
  const seen = new Set<string>();

  function report(node: ts.Node, rule: Rule) {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 - offset;
    const key = rule + ':' + line;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ severity: 'error', rule, message: messages[rule], line });
  }

  function checkModule(node: ts.Node, name: string) {
    if (name === 'child_process' || name === 'worker_threads' || name === 'cluster') report(node, 'no-child-process');
    if (name === 'fs') report(node, 'no-direct-fs');
    if (networkModules.has(name)) report(node, 'no-direct-net');
  }

  function checkLoad(node: ts.Node, rule: 'no-import-meta' | 'no-require', specifier?: ts.Expression) {
    report(node, rule);
    if (!specifier) return;
    const name = evalStaticString(specifier);
    if (name) checkModule(node, name.replace(/^node:/, '').split('/', 1)[0]);
  }

  function checkGlobal(node: ts.Node, name: string) {
    checkModule(node, name);
    if (l1 && globals.has(name)) report(node, 'l1-no-global');
    if (l1 && name === 'Proxy') report(node, 'l1-no-reflection');
    if (name === 'require') report(node, 'no-require');
    if (name === '__proto__') report(node, 'no-proto-pollution');
    if (name === 'process') report(node, 'no-process-env');
    if (name === 'eval' || name === 'Function') report(node, 'no-eval');
    if (l1 && (name === 'fetch' || name === 'XMLHttpRequest' || name === 'WebSocket' || name === 'EventSource')) {
      report(node, 'l1-no-fetch');
    }
  }

  function checkMember(node: ts.Node, owner: string | undefined, name: string | undefined) {
    if (name === undefined) {
      if (restricted.has(owner ?? '')) report(node, 'no-proto-pollution');
      return;
    }
    if ((owner === 'Object' || owner === 'Reflect') && reflection.has(name)) report(node, 'no-proto-pollution');
    if (name === 'prototype') report(node, 'no-proto-pollution');
    if (globals.has(owner ?? '') || (l1 && owner === 'this')) checkGlobal(node, name);
    if (l1 && owner === 'Reflect' && name === 'get') report(node, 'l1-no-reflection');
    if (l1 && owner === 'Atomics' && (name === 'wait' || name === 'waitAsync')) report(node, 'l1-no-wait');
    if (owner === 'module' && name === 'require') report(node, 'no-require');
    if (l1 && owner === 'broker.http' && name === 'fetch') report(node, 'l1-no-fetch');
    if (name === 'constructor' || name === '__proto__'
      || (name === 'setPrototypeOf' && (owner === 'Object' || owner === 'Reflect'))) {
      report(node, 'no-proto-pollution');
    }
    if (l1 && ((owner === 'Math' && name === 'random') || (owner === 'performance' && name === 'timeOrigin')
      || ((owner === 'Date' || owner === 'performance') && name === 'now')
      || (owner === 'crypto' && randomMethods.has(name)))) {
      report(node, 'l1-no-nondeterminism');
    }
  }

  function checkCall(node: ts.CallExpression | ts.NewExpression) {
    const callee = node.expression;
    const [first, second] = node.arguments ?? [];
    if (callee.kind === ts.SyntaxKind.ImportKeyword) checkLoad(node, 'no-import-meta', first);
    const name = rootName(callee);
    if (name === 'require') checkLoad(node, 'no-require', first);
    if (l1 && name === 'Date' && (ts.isCallExpression(node) || !first)) {
      report(node, 'l1-no-nondeterminism');
    }
    if (first && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) {
      const owner = rootName(callee.expression);
      const method = memberName(callee);
      const target = rootName(first);
      if (second && ((owner === 'Reflect' && method === 'get')
        || ((owner === 'Reflect' || owner === 'Object') && method === 'getOwnPropertyDescriptor'))) {
        checkMember(node, target, evalStaticString(second));
      }
      if (l1 && owner === 'Object' && method === 'getOwnPropertyDescriptor'
        && (globals.has(target ?? '') || target === 'this')) {
        report(node, 'l1-no-reflection');
      }
    }
  }

  function visit(node: ts.Node): void {
    if (l1 && ts.isWithStatement(node)) {
      report(node, 'l1-no-with');
    } else if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      checkLoad(node, 'no-import-meta', node.moduleSpecifier);
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      report(node, 'no-import-meta');
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      checkCall(node);
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      checkMember(node, rootName(node.expression), memberName(node));
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const decl = node.parent.parent;
      const key = node.propertyName ?? node.name;
      const name = ts.isComputedPropertyName(key) ? evalStaticString(key.expression)
        : ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : undefined;
      const owner = ts.isVariableDeclaration(decl) && decl.initializer ? rootName(decl.initializer) : undefined;
      checkMember(node, owner, name);
    } else if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const key = node.name;
      const name = ts.isComputedPropertyName(key) ? evalStaticString(key.expression) : key.text;
      const assignment = node.parent.parent;
      if (ts.isBinaryExpression(assignment) && assignment.left === node.parent
        && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        checkMember(node, rootName(assignment.right), name);
      } else if (name === '__proto__') report(node, 'no-proto-pollution');
    } else if (ts.isIdentifier(node)) {
      // A property label (broker.fs, { process: ... }) is not a global reference.
      const parent = node.parent;
      if (('name' in parent && parent.name === node && !ts.isShorthandPropertyAssignment(parent))
        || (ts.isBindingElement(parent) && parent.propertyName === node)) return;
      const symbol = ts.isShorthandPropertyAssignment(parent)
        ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
      if (!symbol?.declarations?.length) checkGlobal(node, node.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(file);
  return issues;
}

/** Audit JS expressions or modules before execution. Runtime isolation still applies. */
export function auditCapabilitySource(
  sourceCode: string,
  tier: 'L1_FRAGMENT' | 'L2_CAPSULE' | 'L3_RELEASE',
): StaticAuditReport {
  const scannedAt = new Date().toISOString();
  function failure(rule: string, message: string, line?: number): StaticAuditReport {
    return { passed: false, scannedAt, issues: [{ severity: 'error', rule, message, line }] };
  }
  // Pre-parse security policy for untrusted source on the host TypeScript parser.
  if (Buffer.byteLength(sourceCode, 'utf8') > 256 * 1024) {
    return failure('max-source-size', 'Capability source exceeds 256 KiB limit.');
  }

  try {
    const expression = parse(`const __oagent_cap__ = (\n${sourceCode}\n);`);
    const { file, program, diagnostic } = expression.diagnostic ? parse(sourceCode) : expression;
    if (diagnostic) {
      const line = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
      return failure('syntax-error', ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'), line);
    }
    const issues = scan(file, program.getTypeChecker(), tier === 'L1_FRAGMENT', expression.diagnostic ? 0 : 1);
    return { passed: issues.length === 0, issues, scannedAt };
  } catch (error) {
    // Deeply nested inputs can exhaust the parser or visitor stack below the byte limit.
    return failure('analysis-error', `Cannot safely analyze capability source: ${String(error)}`);
  }
}
