import type { ComputerAction, ErrandTargetInfo } from "./computer-actions.js";
import type { ErrandOverlay } from "./errand-overlay.js";

export interface ErrandSurfaceGeometry {
  width: number;
  height: number;
  monitorId: string | null;
  dpi: number;
}

export type ErrandActionDecision =
  | "proceed"
  | "halt"
  | { approvedNavigationRevision?: number; canDispatch?: () => boolean };

/** The driver owns the transport and must honor the pre-dispatch decision for every action. */
export interface ErrandSurfaceSession<Target = ErrandTargetInfo> {
  readonly geometry: ErrandSurfaceGeometry;
  captureForModel(): Promise<Buffer>;
  captureForPeople(): Promise<Buffer>;
  isClosed(): boolean;
  onClosed(listener: () => void): () => void;
  close(): Promise<void>;
  overlay: ErrandOverlay;
  /** A missing description means the target could not be inspected. */
  describeTarget(x: number, y: number): Promise<Target | null>;
  describeFocused(): Promise<Target | null>;
  runActions(
    actions: ComputerAction[],
    beforeAction: (action: ComputerAction, index: number) => Promise<ErrandActionDecision>,
  ): Promise<{ ran: number; halted: boolean; error?: string }>;
}
