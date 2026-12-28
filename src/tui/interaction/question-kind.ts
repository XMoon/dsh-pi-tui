export function isFixedCuaApproval(question: { readonly id: string; readonly intent?: { readonly kind: string } }): boolean {
  return (question.id === 'cua-app-access' || question.id === 'cua-system-input')
    && question.intent?.kind === 'approval'
}
