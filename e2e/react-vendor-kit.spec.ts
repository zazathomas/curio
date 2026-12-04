import { expect, test } from '@playwright/test';
import { createArtifact, signIn } from './helpers';

const REACT_SHOWCASE = `
import { useMemo, useState } from 'react';
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CopyButton,
  DataTable,
  Dialog,
  Markdown,
  StatCard,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
} from '@curio/ui';
import { ReactFlow, Background, Controls } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { motion } from 'motion/react';
import { format } from 'date-fns';
import Papa from 'papaparse';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

const SAMPLE_CSV = [
  'service,region,latency',
  'Inference,us-east,18',
  'Storage,eu-west,42',
  'Gateway,us-west,11',
].join('\\n');

const NODES = [
  { id: '1', position: { x: 20, y: 20 }, data: { label: 'Client Agent' } },
  { id: '2', position: { x: 240, y: 20 }, data: { label: 'Curio Sandbox' } },
];
const EDGES = [{ id: 'e1-2', source: '1', target: '2' }];

export default function App() {
  const [dialogOpen, setDialogOpen] = useState(false);

  const rows = useMemo(() => {
    const parsed = Papa.parse(SAMPLE_CSV, { header: true });
    return parsed.data.map((row) => ({
      service: row.service,
      region: row.region,
      latency: Number(row.latency),
    }));
  }, []);

  const columns = useMemo(
    () => [
      { accessorKey: 'service', header: 'Service' },
      { accessorKey: 'region', header: 'Region' },
      { accessorKey: 'latency', header: 'Latency (ms)' },
    ],
    [],
  );

  const formattedDate = format(new Date(2026, 0, 15), 'yyyy-MM-dd');
  const safeInline = DOMPurify.sanitize(marked.parseInline('**Sanitized** <img src=x onerror=alert(1)>'));
  const mergedClass = twMerge(clsx('p-6', 'space-y-4'), cn('bg-white', 'text-neutral-900'));

  return (
    <div className={mergedClass} data-testid="vendor-kit-root">
      <motion.div initial={{ opacity: 0.5 }} animate={{ opacity: 1 }} data-testid="motion-banner">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-bold">Vendor Kit Showcase</h1>
          <div className="flex items-center gap-2">
            <Badge variant="success" data-testid="formatted-date">{formattedDate}</Badge>
            <CopyButton text="curio://showcase" label="Copy URI" />
            <button
              type="button"
              onClick={() => setDialogOpen(true)}
              data-testid="open-ui-dialog"
              className="rounded border px-3 py-1 text-xs font-medium"
            >
              Open Details
            </button>
          </div>
        </div>
      </motion.div>

      <div className="grid grid-cols-2 gap-3">
        <StatCard label="Services Parsed" value={rows.length} delta="+100%" trend="up" />
        <Card>
          <CardHeader><CardTitle>Inline Sanitizer</CardTitle></CardHeader>
          <CardContent>
            <span data-testid="inline-sanitized">{safeInline.includes('onerror') ? 'UNSAFE' : 'SAFE'}</span>
          </CardContent>
        </Card>
      </div>

      <Tabs defaultValue="table">
        <TabsList>
          <TabsTrigger value="table">Data Table</TabsTrigger>
          <TabsTrigger value="markdown">Markdown</TabsTrigger>
          <TabsTrigger value="flow">Architecture Flow</TabsTrigger>
        </TabsList>

        <TabsContent value="table">
          <DataTable data={rows} columns={columns} searchPlaceholder="Search services…" />
        </TabsContent>

        <TabsContent value="markdown">
          <div data-testid="ui-markdown">
            <Markdown>{['## Safe Render', '', 'Hello **Curio UI**!<script>window.__xss = 1</script>'].join('\\n')}</Markdown>
          </div>
        </TabsContent>

        <TabsContent value="flow">
          <div style={{ height: 240 }} data-testid="react-flow-canvas">
            <ReactFlow nodes={NODES} edges={EDGES} fitView>
              <Background />
              <Controls />
            </ReactFlow>
          </div>
        </TabsContent>
      </Tabs>

      <Dialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        title="Modal Details"
        description="Rendered by @curio/ui Dialog."
      >
        <p data-testid="ui-dialog-body">Offline modal content verified.</p>
      </Dialog>
    </div>
  );
}
`;

test.describe('React artifact vendored libraries & @curio/ui kit (offline)', () => {
  test('renders @curio/ui, @tanstack/react-table, marked+dompurify, @xyflow/react, motion/react, date-fns, and papaparse with external network aborted', async ({
    page,
    context,
  }) => {
    const externalRequests: string[] = [];
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:') || url.startsWith('data:') || url.startsWith('blob:')) {
        return route.continue();
      }
      externalRequests.push(url);
      return route.abort();
    });

    await signIn(context, 'vendor-kit@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Vendor Kit Showcase',
      type: 'application/vnd.curio.react',
      content: REACT_SHOWCASE,
    });

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`/a/${artifact.slug}`);
    const frame = page.frameLocator('iframe[data-testid="artifact-frame"]');

    // Core @curio/ui + motion/react + date-fns + papaparse + DOMPurify check
    await expect(frame.getByTestId('vendor-kit-root')).toBeVisible({ timeout: 20_000 });
    await expect(frame.getByTestId('formatted-date')).toHaveText('2026-01-15');
    await expect(frame.getByTestId('inline-sanitized')).toHaveText('SAFE');
    await expect(frame.getByText('Services Parsed')).toBeVisible();

    // @tanstack/react-table via DataTable: verify CSV rows + live search filter
    await expect(frame.getByText('Inference')).toBeVisible();
    await expect(frame.getByText('Storage')).toBeVisible();
    await frame.getByPlaceholder('Search services…').fill('Gateway');
    await expect(frame.getByText('Gateway')).toBeVisible();
    await expect(frame.getByText('Inference')).toBeHidden();

    // @curio/ui Tabs -> safe Markdown (marked + DOMPurify strips <script>)
    await frame.getByRole('tab', { name: 'Markdown' }).click();
    await expect(frame.getByTestId('ui-markdown')).toContainText('Safe Render');
    await expect(frame.getByTestId('ui-markdown')).toContainText('Hello Curio UI!');
    const hasScript = await frame.getByTestId('ui-markdown').locator('script').count();
    expect(hasScript).toBe(0);

    // @curio/ui Tabs -> @xyflow/react renders interactive flow nodes
    await frame.getByRole('tab', { name: 'Architecture Flow' }).click();
    await expect(frame.getByTestId('react-flow-canvas')).toBeVisible();
    await expect(frame.getByText('Client Agent')).toBeVisible();
    await expect(frame.getByText('Curio Sandbox')).toBeVisible();

    // @curio/ui Dialog opens and closes cleanly
    await frame.getByTestId('open-ui-dialog').click();
    await expect(frame.getByTestId('ui-dialog-body')).toHaveText('Offline modal content verified.');
    await frame.getByRole('button', { name: 'Close dialog' }).click();
    await expect(frame.getByTestId('ui-dialog-body')).toBeHidden();

    expect(pageErrors).toEqual([]);
    expect(externalRequests).toEqual([]);
  });
});
