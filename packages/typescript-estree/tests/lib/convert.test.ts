import type { TSESTree } from '@typescript-eslint/types';

import { AST_NODE_TYPES } from '@typescript-eslint/types';
import * as ts from 'typescript';

import type { TSNode } from '../../src';
import type { ConverterOptions } from '../../src/convert';

import { Converter } from '../../src/convert';

describe('convert', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  function convertCode(code: string): ts.SourceFile {
    return ts.createSourceFile(
      'text.ts',
      code,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TSX,
    );
  }

  it('uses the adjacent closing tokens for nested type parameters', () => {
    const ast = convertCode('type T = Box<Box<string>>;');
    const program = new Converter(ast).convertProgram();
    const typeAlias = program.body[0] as TSESTree.TSTypeAliasDeclaration;
    const outerType = typeAlias.typeAnnotation as TSESTree.TSTypeReference;
    const innerType = outerType.typeArguments?.params[0] as
      TSESTree.TSTypeReference | undefined;

    expect(outerType.typeArguments?.range).toStrictEqual([12, 25]);
    expect(innerType?.typeArguments?.range).toStrictEqual([16, 24]);
  });

  it('finds a type parameter closing token after a comment', () => {
    const code = 'type T = Box<string /* comment */ >;';
    const ast = convertCode(code);
    const program = new Converter(ast).convertProgram();
    const typeAlias = program.body[0] as TSESTree.TSTypeAliasDeclaration;
    const typeReference = typeAlias.typeAnnotation as TSESTree.TSTypeReference;

    expect(typeReference.typeArguments?.range).toStrictEqual([
      12,
      code.indexOf('>', code.indexOf('/*')) + 1,
    ]);
  });

  it('uses the closing token after nested types for type parameters', () => {
    const ast = convertCode('type T<A extends Box<B>> = A;');
    const program = new Converter(ast).convertProgram();
    const typeAlias = program.body[0] as TSESTree.TSTypeAliasDeclaration;

    expect(typeAlias.typeParameters?.range).toStrictEqual([6, 24]);
  });

  it('starts a named export declaration after a comment', () => {
    const code = 'export /* comment */ const value = 1;';
    const ast = convertCode(code);
    const program = new Converter(ast).convertProgram();
    const exportDeclaration = program
      .body[0] as TSESTree.ExportNamedDeclaration;

    expect(exportDeclaration.declaration?.range[0]).toBe(code.indexOf('const'));
  });

  it('starts a default export declaration after a comment', () => {
    const code = 'export /* comment */ default /* comment */ class Value {}';
    const ast = convertCode(code);
    const program = new Converter(ast).convertProgram();
    const exportDeclaration = program
      .body[0] as TSESTree.ExportDefaultDeclaration;

    expect(exportDeclaration.declaration.range[0]).toBe(code.indexOf('class'));
  });

  /* eslint-disable @typescript-eslint/dot-notation */
  describe('deeplyCopy', () => {
    it('should convert node correctly', () => {
      const ast = convertCode('type foo = ?foo<T> | ?(() => void)?');

      function fakeUnknownKind(node: ts.Node): void {
        ts.forEachChild(node, fakeUnknownKind);
        // @ts-expect-error -- intentionally writing to a readonly field
        node.kind = ts.SyntaxKind.UnparsedPrologue;
      }

      ts.forEachChild(ast, fakeUnknownKind);

      const instance = new Converter(ast);
      expect(instance.convertProgram()).toMatchSnapshot();
    });

    it('should convert node with decorators correctly', () => {
      const ast = convertCode('@test class foo {}');

      const instance = new Converter(ast);

      expect(
        instance['deeplyCopy'](ast.statements[0] as ts.ClassDeclaration),
      ).toMatchSnapshot();
    });

    it('should convert node with type parameters correctly', () => {
      const ast = convertCode('class foo<T> {}');

      const instance = new Converter(ast);

      expect(
        instance['deeplyCopy'](ast.statements[0] as ts.ClassDeclaration),
      ).toMatchSnapshot();
    });

    it('should convert node with type arguments correctly', () => {
      const ast = convertCode('new foo<T>()');

      const instance = new Converter(ast);

      expect(
        instance['deeplyCopy'](
          (ast.statements[0] as ts.ExpressionStatement)
            .expression as ts.NewExpression,
        ),
      ).toMatchSnapshot();
    });

    it('should convert array of nodes', () => {
      const ast = convertCode('new foo<T>()');

      const instance = new Converter(ast);
      expect(instance['deeplyCopy'](ast)).toMatchSnapshot();
    });

    it('should fail on unknown node', () => {
      const ast = convertCode('type foo = ?foo<T> | ?(() => void)?');

      const instance = new Converter(ast, {
        errorOnUnknownASTType: true,
      });

      expect(() => instance['deeplyCopy'](ast)).toThrow(
        'Unknown AST_NODE_TYPE: "TSSourceFile"',
      );
    });
  });
  /* eslint-enable @typescript-eslint/dot-notation */

  it('nodeMaps should contain basic nodes', () => {
    const ast = convertCode(`
      'test';
      2;
      class foo {};
      type bar = {};
    `);

    const instance = new Converter(ast, {
      shouldPreserveNodeMaps: true,
    });
    instance.convertProgram();
    const maps = instance.getASTMaps();

    function checkMaps(child: ts.Node | ts.SourceFile): void {
      child.forEachChild(node => {
        if (
          node.kind !== ts.SyntaxKind.EndOfFileToken &&
          node.kind !== ts.SyntaxKind.JsxAttributes &&
          node.kind !== ts.SyntaxKind.VariableDeclaration
        ) {
          expect(node).toBe(
            maps.esTreeNodeToTSNodeMap.get(
              maps.tsNodeToESTreeNodeMap.get(node as TSNode),
            ),
          );
        }
        checkMaps(node);
      });
    }

    expect(ast).toBe(
      maps.esTreeNodeToTSNodeMap.get(maps.tsNodeToESTreeNodeMap.get(ast)),
    );
    checkMaps(ast);
  });

  it('nodeMaps should contain jsx nodes', () => {
    const ast = convertCode(`<a.b.c.d.e></a.b.c.d.e>`);

    const instance = new Converter(ast, {
      shouldPreserveNodeMaps: true,
    });
    instance.convertProgram();
    const maps = instance.getASTMaps();

    function checkMaps(child: ts.Node | ts.SourceFile): void {
      child.forEachChild(node => {
        if (
          node.kind !== ts.SyntaxKind.EndOfFileToken &&
          node.kind !== ts.SyntaxKind.JsxAttributes
        ) {
          expect(node).toBe(
            maps.esTreeNodeToTSNodeMap.get(
              maps.tsNodeToESTreeNodeMap.get(node as TSNode),
            ),
          );
        }
        checkMaps(node);
      });
    }

    expect(ast).toBe(
      maps.esTreeNodeToTSNodeMap.get(maps.tsNodeToESTreeNodeMap.get(ast)),
    );
    checkMaps(ast);
  });

  it('nodeMaps should contain export node', () => {
    const ast = convertCode(`export function foo () {}`);

    const instance = new Converter(ast, {
      shouldPreserveNodeMaps: true,
    });
    const program = instance.convertProgram();
    const maps = instance.getASTMaps();

    function checkMaps(child: ts.Node | ts.SourceFile): void {
      child.forEachChild(node => {
        if (node.kind !== ts.SyntaxKind.EndOfFileToken) {
          expect(ast).toBe(
            maps.esTreeNodeToTSNodeMap.get(maps.tsNodeToESTreeNodeMap.get(ast)),
          );
        }
        checkMaps(node);
      });
    }

    expect(ast).toBe(
      maps.esTreeNodeToTSNodeMap.get(maps.tsNodeToESTreeNodeMap.get(ast)),
    );

    expect(program.body[0]).not.toBe(
      maps.tsNodeToESTreeNodeMap.get(ast.statements[0] as TSNode),
    );
    checkMaps(ast);
  });

  it.each(['get', 'has', 'set', 'delete'] as const)(
    'lazily populates node maps when first used with %s',
    operation => {
      const ast = convertCode('const value = 1;');
      const instance = new Converter(ast, { shouldPreserveNodeMaps: true });
      const program = instance.convertProgram();
      const maps = instance.getASTMaps();
      const tsNodeMap = maps.tsNodeToESTreeNodeMap as WeakMap<
        ts.Node,
        TSESTree.Node
      >;
      const estreeNodeMap = maps.esTreeNodeToTSNodeMap as WeakMap<
        TSESTree.Node,
        ts.Node
      >;
      const declaration = ast.statements[0];
      const estreeDeclaration = program.body[0];

      expect(tsNodeMap).toBeInstanceOf(WeakMap);
      expect(estreeNodeMap).toBeInstanceOf(WeakMap);

      switch (operation) {
        case 'get':
          expect(tsNodeMap.get(declaration)).toBe(estreeDeclaration);
          expect(estreeNodeMap.get(estreeDeclaration)).toBe(declaration);
          break;
        case 'has':
          expect(tsNodeMap.has(declaration)).toBe(true);
          expect(estreeNodeMap.has(estreeDeclaration)).toBe(true);
          break;
        case 'set':
          tsNodeMap.set(declaration, program);
          estreeNodeMap.set(estreeDeclaration, ast);
          expect(tsNodeMap.get(ast)).toBe(program);
          expect(tsNodeMap.get(declaration)).toBe(program);
          expect(estreeNodeMap.get(program)).toBe(ast);
          expect(estreeNodeMap.get(estreeDeclaration)).toBe(ast);
          break;
        case 'delete':
          expect(tsNodeMap.delete(declaration)).toBe(true);
          expect(estreeNodeMap.delete(estreeDeclaration)).toBe(true);
          expect(tsNodeMap.has(declaration)).toBe(false);
          expect(estreeNodeMap.has(estreeDeclaration)).toBe(false);
          expect(tsNodeMap.get(ast)).toBe(program);
          expect(estreeNodeMap.get(program)).toBe(ast);
          break;
      }
    },
  );

  /* eslint-disable @typescript-eslint/dot-notation */
  describe('createNode', () => {
    it('should correctly create node with range and loc set', () => {
      const ast = convertCode('');
      const instance = new Converter(ast, {
        shouldPreserveNodeMaps: true,
      });

      const tsNode: ts.KeywordToken<ts.SyntaxKind.AbstractKeyword> = {
        ...ts.factory.createToken(ts.SyntaxKind.AbstractKeyword),
        end: 10,
        pos: 0,
      };
      const convertedNode = instance['createNode'](tsNode, {
        loc: {
          end: {
            column: 25,
            line: 15,
          },
          start: {
            column: 20,
            line: 10,
          },
        },
        range: [0, 20],
        type: AST_NODE_TYPES.TSAbstractKeyword,
      });
      expect(convertedNode).toStrictEqual({
        loc: {
          end: {
            column: 25,
            line: 15,
          },
          start: {
            column: 20,
            line: 10,
          },
        },
        range: [0, 20],
        type: AST_NODE_TYPES.TSAbstractKeyword,
      });
    });
  });
  /* eslint-enable @typescript-eslint/dot-notation */

  describe('should throw error on jsDoc node', () => {
    const jsDocCode = [
      'const x: function(new: number, string);',
      'const x: function(this: number, string);',
      'var g: function(number, number): number;',
    ] as const;

    it.for(jsDocCode)('%s', (code, { expect }) => {
      const ast = convertCode(code);

      const instance = new Converter(ast);
      expect(() => instance.convertProgram()).toThrow(
        'JSDoc types can only be used inside documentation comments.',
      );
    });
  });

  describe('allowInvalidAST', () => {
    const code = 'const;';

    it(`throws an error for an invalid AST when allowInvalidAST is false`, () => {
      const ast = convertCode(code);

      const instance = new Converter(ast);

      expect(() => instance.convertProgram()).toThrow(
        'A variable declaration list must have at least one variable declarator.',
      );
    });

    it(`does not throw an error for an invalid AST when allowInvalidAST is true`, () => {
      const ast = convertCode(code);

      const instance = new Converter(ast, {
        allowInvalidAST: true,
      });

      expect(() => instance.convertProgram()).not.toThrow();
    });
  });

  describe('suppressDeprecatedPropertyWarnings', () => {
    const makeNodeGetter =
      <
        // Small convenience for testing the nodes:
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
        S extends ts.Statement,
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
        TNode extends TSESTree.Node,
      >(
        code: string,
        tsToEsNode: (statement: S) => TSNode,
      ) =>
      (converterOptions?: ConverterOptions): TNode => {
        const ast = convertCode(code);
        const instance = new Converter(ast, {
          shouldPreserveNodeMaps: true,
          ...converterOptions,
        });

        instance.convertProgram();

        return instance
          .getASTMaps()
          .tsNodeToESTreeNodeMap.get(tsToEsNode(ast.statements[0] as S));
      };

    const getEsTsEnumDeclaration = makeNodeGetter<
      ts.EnumDeclaration,
      TSESTree.TSEnumDeclaration
    >('enum Enum { A }', enumDeclaration => enumDeclaration);

    const getEsTsMappedType = makeNodeGetter<
      ts.TypeAliasDeclaration,
      TSESTree.TSMappedType
    >(
      'type MappedType = { [Key in Type]: Value };',
      ({ type }) => type as ts.MappedTypeNode,
    );

    it('warns on a deprecated aliased property access when suppressDeprecatedPropertyWarnings is false', () => {
      const emitWarning = vi
        .spyOn(process, 'emitWarning')
        .mockImplementation(() => {});
      const esTsEnumDeclaration = getEsTsEnumDeclaration({
        suppressDeprecatedPropertyWarnings: false,
      });

      // eslint-disable-next-line @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions
      esTsEnumDeclaration.members;

      expect(emitWarning).toHaveBeenCalledExactlyOnceWith(
        `The 'members' property is deprecated on TSEnumDeclaration nodes. Use 'body.members' instead. See https://tseslint.com/key-property-deprecated.`,
        'DeprecationWarning',
      );
    });

    it('does not warn on a subsequent deprecated aliased property access when suppressDeprecatedPropertyWarnings is false', () => {
      const emitWarning = vi
        .spyOn(process, 'emitWarning')
        .mockImplementation(() => {});
      const esTsEnumDeclaration = getEsTsEnumDeclaration({
        suppressDeprecatedPropertyWarnings: false,
      });

      /* eslint-disable @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions */
      esTsEnumDeclaration.members;
      esTsEnumDeclaration.members;
      /* eslint-enable @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions */

      expect(emitWarning).toHaveBeenCalledOnce();
    });

    it('does not warn on a deprecated aliased property access when suppressDeprecatedPropertyWarnings is true', () => {
      const emitWarning = vi
        .spyOn(process, 'emitWarning')
        .mockImplementation(() => {});
      const esTsEnumDeclaration = getEsTsEnumDeclaration({
        suppressDeprecatedPropertyWarnings: true,
      });

      // eslint-disable-next-line @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions
      esTsEnumDeclaration.members;

      expect(emitWarning).not.toHaveBeenCalled();
    });

    it('does not allow enumeration of deprecated aliased properties', () => {
      const esTsEnumDeclaration = getEsTsEnumDeclaration();

      expect(Object.keys(esTsEnumDeclaration)).not.toContain('members');
    });

    it('allows writing to the deprecated aliased property as a new enumerable value', () => {
      const esTsEnumDeclaration = getEsTsEnumDeclaration();

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      esTsEnumDeclaration.members = [];

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      expect(esTsEnumDeclaration.members).toStrictEqual([]);
      expect(Object.keys(esTsEnumDeclaration)).toContain('members');
    });

    it('warns on a deprecated getter property access when suppressDeprecatedPropertyWarnings is false', () => {
      const emitWarning = vi
        .spyOn(process, 'emitWarning')
        .mockImplementation(() => {});
      const tsMappedType = getEsTsMappedType({
        suppressDeprecatedPropertyWarnings: false,
      });

      // eslint-disable-next-line @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions
      tsMappedType.typeParameter;

      expect(emitWarning).toHaveBeenCalledExactlyOnceWith(
        `The 'typeParameter' property is deprecated on TSMappedType nodes. Use 'constraint' and 'key' instead. See https://tseslint.com/key-property-deprecated.`,
        'DeprecationWarning',
      );
    });

    it('does not warn on a subsequent deprecated getter property access when suppressDeprecatedPropertyWarnings is false', () => {
      const emitWarning = vi
        .spyOn(process, 'emitWarning')
        .mockImplementation(() => {});
      const tsMappedType = getEsTsMappedType({
        suppressDeprecatedPropertyWarnings: false,
      });

      /* eslint-disable @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions */
      tsMappedType.typeParameter;
      tsMappedType.typeParameter;
      /* eslint-enable @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions */

      expect(emitWarning).toHaveBeenCalledOnce();
    });

    it('does not warn on a deprecated getter property access when suppressDeprecatedPropertyWarnings is true', () => {
      const emitWarning = vi
        .spyOn(process, 'emitWarning')
        .mockImplementation(() => {});
      const tsMappedType = getEsTsMappedType({
        suppressDeprecatedPropertyWarnings: true,
      });

      // eslint-disable-next-line @typescript-eslint/no-deprecated, @typescript-eslint/no-unused-expressions
      tsMappedType.typeParameter;

      expect(emitWarning).not.toHaveBeenCalled();
    });

    it('does not allow enumeration of deprecated getter properties', () => {
      const tsMappedType = getEsTsMappedType();

      expect(Object.keys(tsMappedType)).not.toContain('typeParameter');
    });

    it('allows writing to the deprecated getter property as a new enumerable value', () => {
      const tsMappedType = getEsTsMappedType();

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      tsMappedType.typeParameter = undefined!;

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      expect(tsMappedType.typeParameter).toBeUndefined();
      expect(Object.keys(tsMappedType)).toContain('typeParameter');
    });
  });

  describe('tagged template literal cooked', () => {
    const getTemplateElement = (code: string): TSESTree.TemplateElement[] => {
      const result = convertCode(code);
      const converter = new Converter(result);
      const program = converter.convertProgram();

      const taggedTemplate = program.body.find(
        b => b.type === AST_NODE_TYPES.ExpressionStatement,
      );
      const expression = taggedTemplate?.expression;
      if (expression?.type !== AST_NODE_TYPES.TaggedTemplateExpression) {
        throw new Error('TaggedTemplateExpression not found');
      }
      return expression.quasi.quasis;
    };

    const invalidEscapeSequences = [String.raw`\uXXXX`, String.raw`\xQW`];

    it('should set cooked to null for invalid escape sequences in tagged template literals', () => {
      const code = `tag\`${invalidEscapeSequences[0]}${invalidEscapeSequences[1]}\``;
      const templateElement = getTemplateElement(code);

      expect(templateElement[0].value.cooked).toBeNull();
    });

    it('should set cooked to null for mixed valid and invalid escape sequences', () => {
      const code = `tag\`\n${invalidEscapeSequences[0]}\u{1111}\t\${}${invalidEscapeSequences[1]}\``;
      const templateElement = getTemplateElement(code);

      expect(templateElement[0].value.cooked).toBeNull();
      expect(templateElement[1].value.cooked).toBeNull();
    });

    it('should set cooked to null for invalid escape sequences in the tagged template literal head with expressions', () => {
      const code = `tag\`${invalidEscapeSequences[0]}\${exp}middle\${exp}tail\``;
      const templateElement = getTemplateElement(code);

      expect(templateElement[0].value.cooked).toBeNull();
    });

    it('should set cooked to null for invalid escape sequences in the tagged template literal middle with expressions', () => {
      const code = `tag\`head\${exp}${invalidEscapeSequences[0]}\${exp}tail\``;
      const templateElement = getTemplateElement(code);

      expect(templateElement[1].value.cooked).toBeNull();
    });

    it('should set cooked to null for invalid escape sequences in the tagged template literal tail with expressions', () => {
      const code = `tag\`head\${exp}middle\${exp}${invalidEscapeSequences[0]}\``;
      const templateElement = getTemplateElement(code);

      expect(templateElement[2].value.cooked).toBeNull();
    });

    it('should not set cooked to null for text without invalid escape sequences', () => {
      const code = `tag\`foo\n\\\u1111\t
        bar
        baz\``;
      const templateElement = getTemplateElement(code);

      expect(templateElement[0].value.cooked).toBe(`foo\n\u1111\t
        bar
        baz`);
    });

    it('should not set cooked to null for text without escape sequences', () => {
      const code = `tag\`foo\``;
      const templateElement = getTemplateElement(code);

      expect(templateElement[0].value.cooked).toBe(`foo`);
    });

    it('should not set cooked to null for untagged template literals', () => {
      const code = `const foo = \`${invalidEscapeSequences[0]}\``;
      const result = convertCode(code);
      const converter = new Converter(result);
      const program = converter.convertProgram();

      const variableDeclaration = program.body.find(
        b => b.type === AST_NODE_TYPES.VariableDeclaration,
      );
      const variableDeclarator = variableDeclaration?.declarations[0];
      if (variableDeclarator?.type !== AST_NODE_TYPES.VariableDeclarator) {
        throw new Error('VariableDeclarator not found');
      }
      const init = variableDeclarator.init;
      if (init?.type !== AST_NODE_TYPES.TemplateLiteral) {
        throw new Error('TemplateLiteral not found');
      }
      const templateElement = init.quasis[0];

      expect(templateElement.value.cooked).toBe(`\\uXXXX`);
    });
  });
});
