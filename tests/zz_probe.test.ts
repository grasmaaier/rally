import { it } from 'vitest';
import { initManifold } from '../src/core/manifold';
import { buildTool, overhangArea } from './helpers';
import { TOOL_MAP } from '../src/tools';
import { defaultsOf } from '../src/core/types';
it('probe', async () => {
  const M = await initManifold();
  const tool = TOOL_MAP[process.env.TOOL ?? 'stempels'];
  for (const pr of [{ name: 'std', values: {} }, ...(tool.presets ?? [])]) {
    const res = await buildTool(M, tool, { ...defaultsOf(tool.params), ...pr.values } as any);
    console.log(pr.name, res.ms, 'ms', res.parts.map((p) => `${p.name} [${p.size.map((v) => v.toFixed(1)).join('×')}] oh=${overhangArea(p).toFixed(1)} tri=${p.triangles}`).join(' | '));
    console.log('  W:', res.warnings.join(' / '));
  }
});
