import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Session } from '@deepseek-ai/dsh-session-store'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { buildSessionHeader, checkSessionLog, type SessionId, SessionLogOffset, type SessionHeader } from '@deepseek-ai/dsh-session'

const sessionData = new MemorySessionDataService(new Context())

export function bareSession(id: SessionId, header?: SessionHeader): Session {
  const resolved = header ?? buildSessionHeader(id)
  const log = checkSessionLog(id, resolved, undefined, SessionLogOffset(0), 'snapshot')
  return Session.fromData(new ArraySessionData(log, sessionData), { mode: 'create' })
}
