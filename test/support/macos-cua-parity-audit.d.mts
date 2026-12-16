export function turnPromptAnchor(prompt: { index: number }): number
export function nextTurnEnd(events: readonly any[], prompt: { index: number }): { index: number; events: any[] } | undefined
export function dispatchArguments(dispatch: any): Record<string, any> | undefined
export function dispatchMethod(dispatch: any): string | undefined
export function dispatchParams(dispatch: any): Record<string, any> | undefined
export function dispatchErrorCode(result: any): string | undefined
export function dispatchContentText(result: any): string
export function dispatchJsonContent(result: any): any
export function attachmentRefs(value: unknown, found?: Set<string>): Set<string>
export function attachmentObjectPath(dshHome: string, ref: string): string
export function imageDimensions(buffer: Buffer): { mediaType: string; width: number; height: number } | undefined
export function parseCapabilityPermissions(text: string): { accessibility: boolean; screenRecording: boolean } | undefined
export function auditControlledTrace(input: {
  trace: readonly any[]
  turnDispatches: readonly any[]
  rootCallId: string
  textEditPid: number
  runToken: string
  marker: string
  resolveJson: (dispatch: any) => any
  resolveTypeTextResult: (dispatch: any) => Promise<any>
}): Promise<{
  inputSequence: string[]
  segmentStarts: number[]
  attemptMethods: string[]
  getAppDispatch: any
  listWindowsDispatch: any
  showDispatch: any
  activateDispatch: any
  typeDispatch: any
  attemptStateDispatch: any
  previews: number
  controlledHandle: string
  controlledWindows: any
  segmentFacts: any[]
  typeTextSettled: any
  observationJson: any
}>
export function classifyDisconnectSettlements(results: readonly any[]): { aborts: any[]; late: any[] }
