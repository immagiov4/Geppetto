import { handleMemoryEvent } from '../skills/geppetto-adopt/scripts/memory-hook.mjs';
import { logReads } from '../skills/geppetto-adopt/scripts/hook-events.mjs';

// OpenCode rebuilds the system context for each model request.
export default {
  id: 'geppetto',
  async setup({ session, tool, location }) {
    const cwd = location.directory;
    const contexts = new Map();
    await session.hook('experimental.idle', async ({ sessionID }) => { contexts.delete(sessionID); });
    await session.hook('context', async ({ sessionID, system }) => {
      if (!contexts.has(sessionID)) {
        contexts.set(sessionID, handleMemoryEvent({ cwd, hook_event_name: 'SessionStart', session_id: sessionID }));
      }
      const pending = contexts.get(sessionID);
      const result = await pending.catch(error => {
        if (contexts.get(sessionID) === pending) contexts.delete(sessionID);
        throw error;
      });
      const text = result.hookSpecificOutput?.additionalContext;
      if (text && !system.some(part => part.text === text)) system.push({ type: 'text', text });
    });
    await tool.hook('execute.after', async ({ sessionID, tool, input, status }) => {
      if (tool !== 'read' || status !== 'completed') return;
      await logReads({ cwd, session_id: sessionID, hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { path: input.path } });
    });
  },
};
