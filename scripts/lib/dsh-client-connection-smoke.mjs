import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'

export async function mountConnectionClient(context, connectionClient) {
  await context.plugin(connectionClient, {
    recovery: { get: () => undefined },
  })
}

export async function mountHostConnection(context) {
  await context.plugin({ inject: connectionInject, apply: applyConnection })
}
