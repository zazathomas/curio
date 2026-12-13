import { writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';

// Use Playwright's project-aware IDs, not titles or output from the terminal reporter.
export default class Inventory {
  onBegin(_config, suite) {
    this.tests = suite.allTests();
  }
  onEnd() {
    const rows = this.tests.map(test => ({
      id: test.id,
      file: relative(process.cwd(), test.location.file).split(sep).join('/'),
      ms: test.results.reduce((sum, r) => sum + r.duration, 0),
      ran: test.results.length > 0,
    }));
    writeFileSync(process.env.CURIO_INVENTORY, JSON.stringify(rows));
  }
}
