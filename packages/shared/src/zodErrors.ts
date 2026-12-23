/**
 * Validation wording shared by REST, MCP and the web app. Zod 4's defaults no longer say that a
 * field is simply missing, nor which option was rejected, and agents need both to fix a call.
 */
import { z } from 'zod';

const MAX_ECHO_CHARS = 80;

z.config({
  // Zod's compiled fast path probes `new Function`, which the app CSP forbids and would report.
  jitless: 'document' in globalThis,
  customError: (issue) => {
    if (issue.code === 'invalid_type' && issue.input === undefined) return 'Required';
    if (issue.code === 'invalid_value' && typeof issue.input === 'string' && issue.values.length > 1) {
      const received = issue.input.length > MAX_ECHO_CHARS ? `${issue.input.slice(0, MAX_ECHO_CHARS)}...` : issue.input;
      return `Invalid option "${received}". Expected one of: ${issue.values.map(String).join(', ')}`;
    }
    return undefined;
  },
});
