import ts from 'typescript';

type SymbolEntry = {name:string; kind:string; line:number; signature:string; containerName?:string};

export class Outline {
  readonly symbols:SymbolEntry[] = [];
  readonly imports = new Set<string>();

  add(kind:string, name:string, line:number, header:string, containerName?:string) {
    const signature = header.replace(/\s+/g,' ').trim().replace(/;$/,'');
    this.symbols.push({kind,name,line,signature,...(containerName && {containerName})});
  }
}

export function scriptOutline(relPath:string, text:string) {
  const source = ts.createSourceFile(relPath,text,ts.ScriptTarget.Latest);
  const out = new Outline();
  const line = (node:ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const header = (node:ts.Node, end = node.end) => text.slice(node.getStart(source),end);
  const modifiers = (node:ts.Node) => ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
  const visible = (member:ts.ClassElement|ts.TypeElement) => member.name && !ts.isPrivateIdentifier(member.name) &&
    !modifiers(member).some(m=>m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword);
  const callable = (node:ts.Expression|undefined):node is ts.ArrowFunction|ts.FunctionExpression =>
    !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) out.imports.add(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const ref = node.moduleReference.expression;
      if (ts.isStringLiteral(ref)) out.imports.add(ref.text);
    } else if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)) {
      const name = node.name?.text ?? 'default';
      const kind = ts.isClassDeclaration(node) ? 'class' : ts.isEnumDeclaration(node) ? 'enum' : 'interface';
      const brace = node.getChildren(source).find(child=>child.kind === ts.SyntaxKind.OpenBraceToken);
      out.add(kind,name,line(node.name ?? node),header(node,brace?.getStart(source) ?? node.members.pos));
      if (ts.isEnumDeclaration(node)) continue;
      for (const member of node.members) {
        if (!member.name || !visible(member)) continue;
        const key = member.name.getText(source);
        if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
          out.add('method',key,line(member.name),header(member,member.body?.getStart(source)),name);
        } else if (ts.isMethodSignature(member)) {
          out.add('method',key,line(member.name),header(member),name);
        } else if (ts.isPropertyDeclaration(member) && callable(member.initializer)) {
          out.add('method',key,line(member.name),header(member,member.initializer.body?.getStart(source)),name);
        }
      }
    } else if (ts.isTypeAliasDeclaration(node)) {
      out.add('type',node.name.text,line(node.name),header(node));
    } else if (ts.isFunctionDeclaration(node)) {
      out.add('function',node.name?.text ?? 'default',line(node.name ?? node),header(node,node.body?.getStart(source)));
    } else if (ts.isVariableStatement(node)) {
      const list = node.declarationList;
      const kind = list.flags & ts.NodeFlags.Const ? 'const' : list.flags & ts.NodeFlags.Let ? 'let' : 'var';
      const prefix = header(node,list.getStart(source)) + kind + ' ';
      for (const decl of list.declarations) {
        const value = decl.initializer;
        if (value && ts.isCallExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'require'
            && value.arguments.length && ts.isStringLiteral(value.arguments[0])) out.imports.add(value.arguments[0].text);
        if (!ts.isIdentifier(decl.name)) continue;
        const end = callable(value) ? value.body?.getStart(source) : (decl.type ?? decl.name).end;
        out.add(kind,decl.name.text,line(decl.name),prefix+header(decl,end));
      }
    }
  }
  // Dynamic imports can occur inside bodies that the symbol outline skips.
  function collectDynamicImports(node:ts.Node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = node.arguments[0];
      if (spec && ts.isStringLiteralLike(spec)) out.imports.add(spec.text);
    }
    ts.forEachChild(node,collectDynamicImports);
  }
  collectDynamicImports(source);
  return out;
}
