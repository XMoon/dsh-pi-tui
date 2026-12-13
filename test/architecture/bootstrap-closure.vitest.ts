import assert from 'node:assert/strict'
import { test } from 'vitest'
import { compositionFile } from '../support/composition-surface.ts'
import { ownerFile } from '../support/owner-modules.ts'

test('composition connectors preserve live writer, viewer and nested child identity', () => {
  const root = compositionFile('src/app/bootstrap.ts')
  assert.match(root, /getViewedQueueAgent: \(\) => viewerRef\?\.viewedQueueAuthority\(\)/u)
  assert.match(root, /viewer\.enterView\(childId, label, mode, parentSessionId, activity, depth\)/u)
  assert.ok(root.includes('submission.withWriterSection(task)'))
  assert.ok(root.includes('submission.withShellWriterSection(scope, task)'))
  assert.doesNotMatch(root, /writerSection: submission\.withWriterSection\b/u)
})

test('the persisted busy-Enter preference is read from the settings owner', () => {
  // Review note: this is a persisted TUI input preference, not a lifecycle or
  // identity fact, so it must not travel in the event adapter's lifecycle group.
  const events = ownerFile('src/app/surface/application-events.ts')
  const lifecycleAt = events.indexOf('export interface ApplicationEventsLifecycle')
  assert.ok(lifecycleAt > 0, 'the application-events owner must declare its lifecycle group')
  const lifecycleBody = events.slice(lifecycleAt, events.indexOf('\n}', lifecycleAt))
  assert.doesNotMatch(lifecycleBody, /busyEnter/u,
    'the lifecycle group must not carry the persisted busy-Enter preference')
  assert.match(events, /deps\.settings\.busyEnter\(\)/u,
    'the event adapter must read the preference from the settings owner')
  const settings = ownerFile('src/app/surface/settings-runtime.ts')
  assert.match(settings, /busyEnter\(\): string \| undefined/u,
    'the settings owner must expose the persisted busy-Enter preference')
})

test('only the owner that is asked to consume the draft clears the editor', () => {
  // TuiApp's own Ctrl+S path clears + notifies the editor seat BEFORE calling
  // `onSteer`, so the controller must not clear a second time there (a duplicate
  // synchronous notify/revision). The surface `steer-draft` action instead hands
  // the still-present draft over and asks the owner to consume it.
  const owner = ownerFile('src/app/submission/controller.ts')
  assert.equal(owner.split("deps.app().setDraft('')").length - 1, 1,
    'the submission owner must CLEAR the editor in exactly ONE place')
  assert.match(owner, /if \(options\?\.consumeDraft === true\) deps\.app\(\)\.setDraft\(''\)/u,
    'the single clear must be guarded by the explicit consumeDraft request')
  // A5b-5 moved the event adapter (and its two steer seams) into its owner.
  const events = ownerFile('src/app/surface/application-events.ts')
  assert.equal(events.split('submission.steer(').length - 1, 2,
    'exactly two production steer call sites must exist in the event owner (one consume-draft, one already-consumed)')
  // PR2/F4: the surface action shares the synchronous Composer admission; the
  // owner is asked to consume the still-present draft only on the LEGACY
  // verdict (`'held'` already started the attempt and freezes the document).
  assert.match(events, /beginComposerSubmission\(text, 'steer'\)/u,
    'the steer-draft action must enter the ONE composer admission first')
  assert.match(events, /if \(admission === 'legacy'\) deps\.submission\.steer\(text, \{ consumeDraft: true \}\)/u,
    'the legacy verdict asks the owner to consume the still-present draft')
  const onSteer = events.slice(events.indexOf('onSteer: (text) =>'), events.indexOf('onSteer: (text) =>') + 900)
  assert.match(onSteer, /submission\.steer\(text\)/u,
    'the TuiApp onSteer seam must NOT ask for a second consume (the caller already cleared)')
  assert.doesNotMatch(onSteer, /consumeDraft/u,
    'the TuiApp onSteer seam must not pass consumeDraft')
})
