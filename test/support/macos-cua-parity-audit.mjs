/**
 * Pure audit and projection helpers for the macOS CUA Split qualification.
 *
 * Extracted from the retired standalone macOS CUA smoke so the Split test and
 * the CUA tooling discrimination tests exercise the SAME judging code.
 */

import { join } from 'node:path'

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

export function turnPromptAnchor(prompt) {
  return prompt.index + 1
}

/**
 * The turn/end that closes the turn this durable prompt belongs to.
 *
 * @param events - Every event of the Session, in order.
 * @param prompt - The durable `user/message` evidence of the awaited turn.
 * @returns The closing event and its index, or undefined while the turn runs.
 */
export function nextTurnEnd(events, prompt) {
  const afterIndex = turnPromptAnchor(prompt)
  const index = events.findIndex((event, position) => position >= afterIndex && event.type === 'turn/end')
  return index < 0 ? undefined : { index, events }
}

export function dispatchArguments(dispatch) {
  const value = dispatch?.arguments
  if (value !== undefined && typeof value === 'object') return value
  if (typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return undefined
}

export function dispatchMethod(dispatch) {
  return dispatchArguments(dispatch)?.method
}

/** The method params of one official cua dispatch/result event. */
export function dispatchParams(dispatch) {
  const args = dispatchArguments(dispatch)
  return args?.params !== undefined && typeof args.params === 'object' ? args.params : undefined
}

export function dispatchErrorCode(result) {
  const text = JSON.stringify(result?.content ?? result ?? '')
  const match = /"code"\s*:\s*"([A-Z0-9_]+)"/u.exec(text)
  if (match !== null) return match[1]
  // The official PTC error settles as a text block: `Error: <CODE>: <message>`.
  const textMatch = /\bError:\s*([A-Z][A-Z0-9_]+):/u.exec(dispatchContentText(result))
  return textMatch?.[1]
}

export function dispatchContentText(result) {
  const parts = Array.isArray(result?.content) ? result.content : []
  return parts.map(part => typeof part?.text === 'string' ? part.text : '').join('\n')
}

/** Parse the official cua result's JSON text when it carries one. */
export function dispatchJsonContent(result) {
  try {
    return JSON.parse(dispatchContentText(result))
  } catch {
    return undefined
  }
}

export function attachmentRefs(value, found = new Set()) {
  if (typeof value === 'string') {
    const match = /\bsha256:[0-9a-f]{64}\b/u.exec(value)
    if (match !== null) found.add(match[0])
    return found
  }
  if (Array.isArray(value)) {
    for (const item of value) attachmentRefs(item, found)
    return found
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) attachmentRefs(item, found)
  }
  return found
}

export function attachmentObjectPath(dshHome, ref) {
  const digest = ref.slice('sha256:'.length)
  return join(dshHome, 'attachments', 'v1', 'objects', digest.slice(0, 2), digest)
}

export function imageDimensions(buffer) {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mediaType: 'image/png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) return undefined
      const marker = buffer[offset + 1]
      const length = buffer.readUInt16BE(offset + 2)
      if (marker >= 0xc0 && marker <= 0xc3 && offset + 9 <= buffer.length) {
        return { mediaType: 'image/jpeg', width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
      }
      offset += 2 + length
    }
    return undefined
  }
  if (buffer.length >= 16 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buffer.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X' && buffer.length >= 30) {
      return {
        mediaType: 'image/webp',
        width: 1 + buffer.readUIntLE(24, 3),
        height: 1 + buffer.readUIntLE(27, 3),
      }
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      return {
        mediaType: 'image/webp',
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
      }
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21)
      return {
        mediaType: 'image/webp',
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      }
    }
  }
  return undefined
}

export function parseCapabilityPermissions(text) {
  try {
    const value = JSON.parse(text)
    const permissions = value?.permissions ?? value?.result?.permissions
    if (permissions !== undefined && typeof permissions === 'object') return permissions
  } catch {
    // CUA tool text may wrap the JSON in prose; fall through to the narrow
    // extraction below.
  }
  const accessibility = /"accessibility"\s*:\s*(true|false)/u.exec(text)?.[1]
  const screenRecording = /"screenRecording"\s*:\s*(true|false)/u.exec(text)?.[1]
  if (accessibility === undefined || screenRecording === undefined) return undefined
  return { accessibility: accessibility === 'true', screenRecording: screenRecording === 'true' }
}

export async function auditControlledTrace({ trace, turnDispatches, rootCallId, textEditPid, runToken, marker, resolveJson, resolveTypeTextResult }) {
  const inputSequence = trace.map(dispatchMethod)
  // The controlled trace must OPEN with getApp: a leading dispatch would sit
  // before every segment and therefore outside the per-segment audit below, so
  // an unowned `show`/`activate` (which can still raise an already-authorized
  // foreign app and move focus) would have no this-run handle or owned target
  // behind it. Fail closed instead of auditing such a prefix.
  assert(inputSequence[0] === 'getApp',
    `MAC09-08: the controlled call dispatched before obtaining an app handle: ${JSON.stringify(inputSequence)}`)
  const segmentStarts = inputSequence.flatMap((method, index) => method === 'getApp' ? [index] : [])
  const attemptDispatches = segmentStarts.length === 0 ? [] : trace.slice(segmentStarts.at(-1))
  const attemptMethods = attemptDispatches.map(dispatchMethod)
  const firstOf = method => attemptDispatches.find(dispatch => dispatchMethod(dispatch) === method)
  const getAppDispatch = firstOf('getApp')
  const listWindowsDispatch = firstOf('listWindows')
  const showDispatch = firstOf('show')
  const activateDispatch = firstOf('activate')
  const typeDispatch = firstOf('typeText')
  // The observation is the LAST dispatch of the segment (the post-typing read);
  // an earlier getState is a bounded read-only preview and never qualifies.
  const attemptStateDispatch = attemptDispatches.at(-1)
  const TRACE_METHODS = new Set(['getApp', 'listWindows', 'show', 'activate', 'typeText', 'getState'])
  for (const dispatch of trace) {
    assert(TRACE_METHODS.has(dispatchMethod(dispatch)),
      `MAC09-08: the controlled call dispatched a method the scene does not audit: ${dispatchMethod(dispatch)}`)
  }
  // ONE bounded input is a WHOLE-TURN claim: a second CUA root in the same user
  // turn could type without the selected root showing it, so both the turn and
  // the selected root must carry exactly one typeText.
  // A foreign root is judged FIRST so its side effect is reported as such
  // instead of being folded into the turn-wide input count.
  const foreignRoots = turnDispatches.filter(item => item.rootCallId !== rootCallId)
  const FOREIGN_READ_ONLY = new Set(['getApp', 'listWindows', 'getState'])
  const foreignSideEffects = foreignRoots.filter(item => !FOREIGN_READ_ONLY.has(dispatchMethod(item)))
  assert(foreignSideEffects.length === 0,
    `MAC09-08: another cua root in the same user turn dispatched side effects: ${JSON.stringify([...new Set(foreignSideEffects.map(dispatchMethod))])}`)
  const turnTypeTexts = turnDispatches.filter(item => dispatchMethod(item) === 'typeText')
  assert(turnTypeTexts.length === 1,
    `MAC09-08: the user turn triggered ${String(turnTypeTexts.length)} cua typeText calls; the scene claims ONE bounded input`)
  const typeTextDispatches = trace.filter(item => dispatchMethod(item) === 'typeText')
  assert(typeTextDispatches.length === 1,
    `MAC09-08: the controlled root typed ${String(typeTextDispatches.length)} times; the scene claims ONE bounded input`)
  // The qualifying RESULT belongs to the FINAL segment's own typeText: an
  // earlier attempt's success may never stand in for it, and an earlier
  // attempt's failure may not disqualify a recovered program.
  const typeTextSettled = await resolveTypeTextResult(typeDispatch)
  assert(typeTextSettled !== undefined && typeTextSettled.result?.isError !== true,
    `MAC09-08: the controlled typeText failed: ${dispatchErrorCode(typeTextSettled?.result) ?? 'unknown error'} :: ${dispatchContentText(typeTextSettled?.result ?? {}).slice(0, 400)}`)
  const segmentRanges = segmentStarts.map((start, index) =>
    trace.slice(start, segmentStarts[index + 1] ?? trace.length))
  const segmentFacts = []
  let observationJson
  for (const [index, segment] of segmentRanges.entries()) {
    const methods = segment.map(dispatchMethod)
    const final = index === segmentRanges.length - 1
    assert(methods[0] === 'getApp' && methods[1] === 'listWindows',
      `MAC09-08: a controlled segment did not open with getApp -> listWindows: ${JSON.stringify(methods)}`)
    assert(methods.every(method => TRACE_METHODS.has(method) && method !== 'typeText' || final),
      `MAC09-08: a NON-final segment dispatched typeText: ${JSON.stringify(methods)}`)
    const appDispatch = segment[0]
    assert(dispatchParams(appDispatch)?.selector === String(textEditPid),
      `MAC09-08: a controlled getApp selected a target other than this run's exact TextEdit PID: ${JSON.stringify(dispatchParams(appDispatch)?.selector)}`)
    const handle = resolveJson(appDispatch)?.appHandle
    assert(typeof handle === 'string' && handle !== '',
      'MAC09-08: a controlled getApp result carried no app handle')
    const windowDispatch = segment[1]
    assert(dispatchParams(windowDispatch)?.appHandle === handle,
      'MAC09-08: a controlled listWindows did not use its own getApp handle')
    const windows = resolveJson(windowDispatch)
    const ownedWindowIds = (Array.isArray(windows) ? windows : [])
      .filter(window => String(window?.title ?? '').includes(runToken))
      .map(window => window?.windowId)
    assert(ownedWindowIds.length === 1,
      `MAC09-08: the controlled app did not expose exactly one owned cua-blank window in a segment: ${JSON.stringify(ownedWindowIds)}`)
    const ownedWindowId = ownedWindowIds[0]
    const shows = segment.filter(dispatch => dispatchMethod(dispatch) === 'show')
    assert(shows.length >= 1,
      'MAC09-08: a controlled segment never selected the owned cua-blank window (show)')
    for (const show of shows) {
      assert(dispatchParams(show)?.appHandle === handle,
        'MAC09-08: a controlled show did not use its own getApp handle')
      assert(dispatchParams(show)?.windowId === ownedWindowId,
        `MAC09-08: a controlled show selected a window that is not this run's owned cua-blank window: ${JSON.stringify(dispatchParams(show)?.windowId)}`)
    }
    for (const dispatch of segment) {
      const method = dispatchMethod(dispatch)
      if (method === 'getApp' || method === 'show') continue
      assert(dispatchParams(dispatch)?.appHandle === handle,
        `MAC09-08: a controlled ${method} did not use its own segment's getApp handle`)
    }
    // ORDER is part of the proof: the owned window must be selected AFTER this
    // segment's listWindows and BEFORE any side effect. Without this, a trace
    // like getApp,listWindows,typeText,show(owned),getState would type into
    // whatever window was focused and only THEN select the owned one.
    const listWindowsIndex = methods.indexOf('listWindows')
    const showIndexes = methods.flatMap((method, position) => method === 'show' ? [position] : [])
    const activateIndexes = methods.flatMap((method, position) => method === 'activate' ? [position] : [])
    const typeIndexes = methods.flatMap((method, position) => method === 'typeText' ? [position] : [])
    for (const showIndex of showIndexes) {
      assert(showIndex > listWindowsIndex,
        `MAC09-08: a controlled segment selected the owned window BEFORE its listWindows: ${JSON.stringify(methods)}`)
    }
    for (const activateIndex of activateIndexes) {
      assert(activateIndex > listWindowsIndex && (typeIndexes.length === 0 || activateIndex < typeIndexes[0]),
        `MAC09-08: a controlled activate was not between listWindows and the input: ${JSON.stringify(methods)}`)
    }
    for (const typeIndex of typeIndexes) {
      const lastShowBefore = showIndexes.filter(position => position < typeIndex).at(-1)
      assert(lastShowBefore !== undefined,
        `MAC09-08: a controlled segment typed BEFORE selecting the owned cua-blank window: ${JSON.stringify(methods)}`)
      assert(!activateIndexes.some(position => position > typeIndex && position < typeIndexes.at(-1)),
        'MAC09-08: a controlled segment activated the app after typing')
    }
    const segmentTypeTexts = segment.filter(dispatch => dispatchMethod(dispatch) === 'typeText')
    for (const typeText of segmentTypeTexts) {
      assert(dispatchParams(typeText)?.text === marker,
        'MAC09-08: the controlled call typed text other than this run\'s marker')
    }
    if (final && typeIndexes.length === 1) {
      // TARGET PROOF 1 (before the input): the rc.5 provider's `show` ->
      // restoreWindow only clears AXHidden/AXMinimized and never raises or
      // focuses (AXAccess.swift, rc.5 tag), while an app-scoped typeText goes to
      // AXFocusedWindow (AXWorker.swift keyboardRecipient). Showing the owned
      // window therefore proves NOTHING about where the input lands: the app
      // must actually FOCUS the owned window before the input, and the trace
      // must carry that read.
      const prefix = segment.slice(0, typeIndexes[0])
      const beforeInput = prefix
        .flatMap((dispatch, position) => dispatchMethod(dispatch) === 'getState' ? [{ dispatch, position }] : [])
      // The FOCUS proof must be the LAST read before the input and must follow
      // the segment's last show/activate: an earlier `true` cannot carry over a
      // later change of focus, and a read that precedes a show/activate says
      // nothing about where the app is focused when the input runs.
      const lastRead = beforeInput.at(-1)
      assert(lastRead !== undefined,
        'MAC09-08: the controlled attempt never read focusedWindowId before the input')
      const lastFocusChange = prefix
        .flatMap((dispatch, position) => ['show', 'activate'].includes(dispatchMethod(dispatch)) ? [position] : [])
        .at(-1)
      assert(lastFocusChange === undefined || lastRead.position > lastFocusChange,
        `MAC09-08: the focus proof precedes the last show/activate, so no fresh read proves the input target: ${JSON.stringify(methods)}`)
      const lastFocused = resolveJson(lastRead.dispatch)?.focusedWindowId
      assert(lastFocused !== undefined && lastFocused !== null && String(lastFocused) === String(ownedWindowId),
        `MAC09-08: the owned window was not the app's focused window before the input (last read focusedWindowId ${JSON.stringify(lastFocused)}, owned ${JSON.stringify(ownedWindowId)})`)
      // TARGET PROOF 2 (after the input): the observation must be a
      // WINDOW-SCOPED read of the owned window, and the provider must report
      // that same windowId. An app-scoped tree can contain the marker in a
      // different restored document.
      const observation = segment.at(-1)
      assert(dispatchMethod(observation) === 'getState'
        && String(dispatchParams(observation)?.windowId) === String(ownedWindowId),
      'MAC09-08: the observation is not a window-scoped read of the owned window')
      assert(String(resolveJson(observation)?.windowId) === String(ownedWindowId),
        `MAC09-08: the window-scoped observation reported another window: ${JSON.stringify(resolveJson(observation)?.windowId)}`)
      // The marker must be read from THIS owned-window observation's tree: an
      // app-scoped tree (or another window's) can contain the marker elsewhere.
      const observationTree = resolveJson(observation)?.tree
      assert(typeof observationTree === 'string' && observationTree.includes(marker),
        'MAC09-08: the owned-window observation tree does not contain the typed marker')
      observationJson = resolveJson(observation)
    }
    segmentFacts.push({ methods, handle, ownedWindowId, typeTexts: segmentTypeTexts.length })
  }
  assert(segmentFacts.at(-1).typeTexts === 1,
    'MAC09-08: the final segment did not carry the ONE controlled typeText')
  // The CLAIM is one bounded input observed by the same call. `show` of the
  // OWNED window is REQUIRED in every segment (getState carries no window
  // identity, so the explicit selection is the only target proof). A bounded
  // READ-ONLY preview getState before the input is legitimate; the LAST dispatch
  // of the final segment must be the observation getState.
  const previews = attemptMethods.slice(0, attemptMethods.indexOf('typeText'))
    .filter(method => method === 'getState').length
  const sequenceShaped = attemptMethods.at(-1) === 'getState' && previews <= 2
  assert(sequenceShaped,
    `MAC09-08: the controlled root dispatched an unexpected cua method sequence: ${JSON.stringify(inputSequence)} (attempt ${JSON.stringify(attemptMethods)}, previews ${String(previews)})`)
  assert(getAppDispatch !== undefined && dispatchParams(getAppDispatch)?.selector === String(textEditPid),
    'MAC09-08: the official getApp did not select this run\'s exact TextEdit PID')
  const controlledHandle = resolveJson(getAppDispatch)?.appHandle
  assert(typeof controlledHandle === 'string' && controlledHandle !== '',
    'MAC09-08: the official getApp result carried no app handle')
  const controlledWindows = resolveJson(listWindowsDispatch)
  return {
    inputSequence, segmentStarts, attemptMethods, attemptDispatches, getAppDispatch,
    listWindowsDispatch, showDispatch, activateDispatch, typeDispatch, attemptStateDispatch,
    previews, controlledHandle, controlledWindows, segmentFacts, typeTextSettled, observationJson,
  }
}

/**
 * Classify the settlements of the dead Client's pending CUA dispatch (MAC09-10).
 *
 * The rc.5 contract is that the request signal ends the channel with
 * `ASK_ABORTED` (client/ui-user-questions slots.ts). That terminal fact — NOT
 * the mere absence of a late answer — is what proves the abandoned Host ask is
 * no longer live, so the classifier returns the two facts separately and the
 * caller must require `aborts.length > 0`.
 *
 * @param results - every recorded result for the dead dispatch's subCallId.
 * @returns The disconnect aborts and every other (late/foreign) settlement.
 */
export function classifyDisconnectSettlements(results) {
  const codeOf = item => item.error?.code ?? dispatchErrorCode(item)
  const aborts = results.filter(item => item.isError === true && codeOf(item) === 'ASK_ABORTED')
  const late = results.filter(item => !(item.isError === true && codeOf(item) === 'ASK_ABORTED'))
  return { aborts, late }
}
