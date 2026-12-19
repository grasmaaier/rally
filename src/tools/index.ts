import type { ToolDef } from '../core/types';
import { vaseTool } from './vase';
import { gridfinityTool } from './gridfinity';
import { handlesTool } from './handles';
import { jointsTool } from './joints';
import { furnitureTool } from './furniture';
import { planterTool } from './planter';
import { clockTool } from './clock';
import { toothbrushTool } from './toothbrush';
import { lampTool } from './lamp';
import { generativeTool } from './generative';
import { woodworkingTool } from './woodworking';
import { organizersTool } from './organizers';
import { wallLampTool } from './walllamp';
import { speakersTool } from './speakers';
import { stampsTool } from './stamps';
import { embosserTool } from './embosser';
import { puffyTool } from './puffy';

export const TOOLS: ToolDef[] = [vaseTool, planterTool, clockTool, handlesTool, organizersTool, gridfinityTool, jointsTool, furnitureTool, toothbrushTool, lampTool, wallLampTool, generativeTool, woodworkingTool, speakersTool, stampsTool, embosserTool, puffyTool];

export const TOOL_MAP: Record<string, ToolDef> = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
