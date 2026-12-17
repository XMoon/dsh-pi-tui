/**
 * Transport-neutral Action Cards user-action port: the official Host
 * `actionCards` and `pluginRecommendations` Remote operations exposed to the
 * mounted surface without leaking a Client Context or transport object.
 *
 * The official Host services remain the only authority for card decisions,
 * rights and plugin state. A lost or refused transport answer is `undefined`;
 * callers own the visible retry/error state.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/action-cards-port
 */

import type {
  ActionCardFields,
  ActionCardId,
  ActionCardResult,
} from '@deepseek-ai/dsh-action-cards/types'
import type { RecommendationDetails } from '@deepseek-ai/dsh-plugin-recommendations/types'

export interface ActionCardsPort {
  /** Send one user action for a card of the displayed root Session. */
  act(
    sessionId: string,
    cardId: ActionCardId,
    verb: string,
    payload?: ActionCardFields,
  ): Promise<ActionCardResult | undefined>
  /** Read the current catalog text/state for a plugin card. */
  describePlugin(
    sessionId: string,
    cardId: ActionCardId,
  ): Promise<RecommendationDetails | undefined>
}
