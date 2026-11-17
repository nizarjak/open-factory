/**
 * A minimal MCP client for the native harness: enough to list a server's tools and call them,
 * over streamable HTTP or stdio.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import readline from 'node:readline';

export interface McpTool { name: string; description?: string; inputSchema?: Record<string, unknown> }
export interface McpResult { text: string; isError: boolean }
export interface McpClient {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<McpResult>;
  close(): void;
}

const INIT = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'warp-factories-native', version: '1' } };
const resultOf = (r: { content?: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown } | undefined): McpResult => ({
  text: (r?.content ?? []).map((b) => (b.type === 'text' ? b.text ?? '' : `[${b.type}]`)).join('\n') || (r?.structuredContent ? JSON.stringify(r.structuredContent) : ''),
  isError: !!r?.isError,
});

export class McpHttp implements McpClient {
  private id = 0;
  private session?: string;
  private ready?: Promise<void>;
  constructor(private url: string, private headers: Record<string, string> = {}) {}

  private async rpc(method: string, params: unknown, signal?: AbortSignal, notify = false): Promise<any> {
    const res = await fetch(this.url, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.session ? { 'mcp-session-id': this.session } : {}), ...this.headers },
      body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: ++this.id }), method, params }),
    });
    this.session = res.headers.get('mcp-session-id') ?? this.session;
    const text = await res.text();
    if (notify) return undefined;
    if (!res.ok) throw new Error(`MCP server answered ${res.status}: ${text.slice(0, 300)}`);
    // A server may answer with one JSON body or with an event stream carrying it.
    const body = (res.headers.get('content-type') ?? '').includes('text/event-stream')
      ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))).find((m) => m.id === this.id)
      : JSON.parse(text);
    if (body?.error) throw new Error(body.error.message ?? 'MCP error');
    return body?.result;
  }
  private init(): Promise<void> {
    return (this.ready ??= (async () => {
      await this.rpc('initialize', INIT);
      await this.rpc('notifications/initialized', {}, undefined, true).catch(() => undefined);
    })());
  }
  async listTools(): Promise<McpTool[]> {
    await this.init();
    return ((await this.rpc('tools/list', {}))?.tools ?? []) as McpTool[];
  }
  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<McpResult> {
    await this.init();
    return resultOf(await this.rpc('tools/call', { name, arguments: args ?? {} }, signal));
  }
  close() {}
}

export class McpStdio implements McpClient {
  private child: ChildProcessWithoutNullStreams;
  private id = 0;
  private waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private ready?: Promise<void>;
  constructor(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) {
    this.child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const fail = (e: Error) => {
      for (const w of this.waiting.values()) w.reject(e);
      this.waiting.clear();
    };
    this.child.on('error', fail);
    this.child.on('close', () => fail(new Error('the MCP server exited')));
    this.child.stderr.resume();
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => {
      let m: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      const w = m.id === undefined ? undefined : this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id!);
      if (m.error) w.reject(new Error(m.error.message ?? 'MCP error'));
      else w.resolve(m.result);
    });
  }
  private rpc(method: string, params: unknown): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (e) => e && reject(e));
    });
  }
  private init(): Promise<void> {
    return (this.ready ??= (async () => {
      await this.rpc('initialize', INIT);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    })());
  }
  async listTools(): Promise<McpTool[]> {
    await this.init();
    return ((await this.rpc('tools/list', {}))?.tools ?? []) as McpTool[];
  }
  async callTool(name: string, args: unknown): Promise<McpResult> {
    await this.init();
    return resultOf(await this.rpc('tools/call', { name, arguments: args ?? {} }));
  }
  close() {
    this.child.kill('SIGTERM');
  }
}
