// Closed-look rules for 3D code in scene and shared files. Lights belong to <Stage3D> (one rig for
// every scene), materials to the stack's look3d helpers (matte, unlit: one light response, shared
// cache), the WebGL canvas to <Stage3D> (tone mapping, background, post). React Three Fiber
// elements need no import, so the import allowlist cannot see them; these rules read the JSX.
// Pure: one parsed file in, findings out, so the rules can move into a shared lint engine as is.
import ts from 'typescript';

export const LINT3D_RULES = ['no-raw-material', 'no-raw-light', 'no-raw-canvas'] as const;
export type Lint3dRule = (typeof LINT3D_RULES)[number];
export type Lint3dFinding = {rule: Lint3dRule; line: number; col: number; message: string};

// R3F intrinsic elements are lower camelCase (meshBasicMaterial, pointLight); PascalCase names are
// components, e.g. a stack prop that happens to end in "Light".
const RAW_MATERIAL = /^[a-z][A-Za-z0-9]*Material$/;
const RAW_LIGHT = /^[a-z][A-Za-z0-9]*Light$/;
/** Package exports that mount a WebGL canvas: @remotion/three's ThreeCanvas, R3F's Canvas. */
const CANVAS_EXPORTS = new Set(['ThreeCanvas', 'Canvas']);
const CANVAS_MODULES = new Set(['@remotion/three', '@react-three/fiber']);

const MATERIAL_HINT = "take materials from '@stack/three/look3d': material={matte(color)} for solid surfaces, material={unlit(color)} for ink marks (rods, dots, ties); both take {opacity}";
const LIGHT_HINT = '<Stage3D> lights every scene with the same rig; remove it (something that glows uses matte(color, {emissive}))';
const CANVAS_HINT = "build the 3D world inside <Stage3D> from '@stack/three/Stage3D', which owns the canvas, light rig and tone mapping";

const isPackage = (spec: string) => !spec.startsWith('.') && !spec.startsWith('/');

/** Every closed-look violation in one parsed TSX/TS file, in source order. */
export const lint3d = (sf: ts.SourceFile): Lint3dFinding[] => {
  const out: Lint3dFinding[] = [];
  const at = (node: ts.Node) => {
    const {line, character} = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return {line: line + 1, col: character + 1};
  };
  const report = (rule: Lint3dRule, node: ts.Node, message: string) => out.push({rule, ...at(node), message});
  const canvasNamespaces = new Set<string>();

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && isPackage(st.moduleSpecifier.text)) {
      const spec = st.moduleSpecifier.text;
      const b = st.importClause?.namedBindings;
      if (b && ts.isNamedImports(b)) {
        for (const el of b.elements) {
          const name = (el.propertyName ?? el.name).text;
          if (CANVAS_EXPORTS.has(name)) report('no-raw-canvas', el, `${name} from "${spec}" mounts its own WebGL canvas: ${CANVAS_HINT}`);
        }
      } else if (b && ts.isNamespaceImport(b)) canvasNamespaces.add(b.name.text);
    }
    // A shared file re-exporting the canvas would let scenes reach it through a relative import.
    if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) && isPackage(st.moduleSpecifier.text)) {
      const spec = st.moduleSpecifier.text;
      if (!st.exportClause) {
        if (CANVAS_MODULES.has(spec)) report('no-raw-canvas', st, `re-exporting everything from "${spec}" exposes its WebGL canvas: ${CANVAS_HINT}`);
      } else if (ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          const name = (el.propertyName ?? el.name).text;
          if (CANVAS_EXPORTS.has(name)) report('no-raw-canvas', el, `re-exporting ${name} from "${spec}" exposes its own WebGL canvas: ${CANVAS_HINT}`);
        }
      }
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName;
      if (ts.isIdentifier(tag)) {
        if (RAW_MATERIAL.test(tag.text)) report('no-raw-material', node, `<${tag.text}> is a raw material: ${MATERIAL_HINT}`);
        else if (RAW_LIGHT.test(tag.text)) report('no-raw-light', node, `<${tag.text}> is a raw light: ${LIGHT_HINT}`);
      } else if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression) && canvasNamespaces.has(tag.expression.text) && CANVAS_EXPORTS.has(tag.name.text)) {
        report('no-raw-canvas', node, `<${tag.expression.text}.${tag.name.text}> mounts its own WebGL canvas: ${CANVAS_HINT}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
};
