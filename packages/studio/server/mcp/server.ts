// The tool server agents reach over MCP, mounted at /mcp beside /api on the Studio server (loopback
// only, behind the server lock). The protocol, tokens and dispatch are the MCP core in registry.ts;
// this file mounts it and registers the Studio's tools.
import express from 'express';
import {SFX_TOOL_LIST} from '../sfx/tools';
import {mcp} from './launch';

mcp.registerTools(SFX_TOOL_LIST);

/** Mounted by the server at /mcp, outside the /api router. */
export const mcpRouter = (): express.Router => {
  const r = express.Router();
  // The core reads the body itself (with its own size limit); no body parser runs before it.
  r.all('/', (req, res) => {
    void mcp.handle(req, res);
  });
  return r;
};
