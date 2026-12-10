import type { Observation, Screenshot, ScreenshotOptions, TabInfo, BrowserAction } from '@ai-in-browser/protocol';
import type {
  ExtensionConnection, ExecOutcome, ApprovalRequest, ApprovalOutcome, HandoffOutcome,
} from './connection.js';

/** Scriptable in-memory ExtensionConnection for tests and the conformance battery. */
export class FakeExtension implements ExtensionConnection {
  nextObservation: Observation | null = null;
  nextScreenshot: Screenshot | null = null;
  nextTabs: TabInfo[] = [];
  boundTabId: number | null = null;
  approval: ApprovalOutcome = 'approved';
  handoff: HandoffOutcome = 'continued';
  exec: ExecOutcome = { status: 'executed' };

  readonly executed: BrowserAction[] = [];
  readonly approvalRequests: ApprovalRequest[] = [];
  readonly handoffReasons: string[] = [];
  readonly screenshotFormats: Array<'png' | 'jpeg' | undefined> = [];
  readonly screenshotOptions: ScreenshotOptions[] = [];

  async observe(): Promise<Observation> {
    if (!this.nextObservation) throw new Error('FakeExtension: set nextObservation first');
    return this.nextObservation;
  }

  async screenshot(opts?: ScreenshotOptions | 'png' | 'jpeg'): Promise<Screenshot> {
    const o: ScreenshotOptions = typeof opts === 'string' ? { format: opts } : (opts ?? {});
    this.screenshotFormats.push(o.format);
    this.screenshotOptions.push(o);
    if (!this.nextScreenshot) throw new Error('FakeExtension: set nextScreenshot first');
    return this.nextScreenshot;
  }

  async listTabs(): Promise<TabInfo[]> {
    return this.nextTabs.map((t) => ({ ...t, bound: t.tabId === this.boundTabId }));
  }

  async attachTab(tabId?: number): Promise<TabInfo> {
    const target = tabId !== undefined
      ? this.nextTabs.find((t) => t.tabId === tabId)
      : (this.nextTabs.find((t) => t.active) ?? this.nextTabs[0]);
    if (!target) throw new Error('FakeExtension: no matching tab');
    this.boundTabId = target.tabId;
    return { ...target, bound: true };
  }

  async detachTab(): Promise<void> {
    this.boundTabId = null;
  }

  async execute(action: BrowserAction): Promise<ExecOutcome> {
    this.executed.push(action);
    return this.exec;
  }

  async requestApproval(req: ApprovalRequest): Promise<ApprovalOutcome> {
    this.approvalRequests.push(req);
    return this.approval;
  }

  async requestHandoff(reason: string): Promise<HandoffOutcome> {
    this.handoffReasons.push(reason);
    return this.handoff;
  }
}
