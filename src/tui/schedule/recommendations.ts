/**
 * Built-in schedule recommendations shown under an empty ready catalog. Copy is
 * the upstream English recommendation truth; selecting one drafts its prompt in
 * the main composer, never creates a task on its own.
 * @module @xmoon76/dsh-pi-tui/tui/schedule/recommendations
 */

export interface ScheduleRecommendation {
  readonly id: string
  readonly title: string
  readonly cadence: string
  readonly prompt: string
}

export const SCHEDULE_RECOMMENDATIONS: readonly ScheduleRecommendation[] = [
  {
    id: 'dailyBrief',
    title: 'Daily brief',
    cadence: 'Weekdays at 9:00',
    prompt: 'Create an automation task named "Daily brief": every weekday at 9:00, review the last 24 hours of changes in the current workspace and list what needs my follow-up and what to do first today; when the workspace is a code repository, also cover new commits, pull requests awaiting my review, and failing CI.',
  },
  {
    id: 'weeklyReview',
    title: 'Weekly review',
    cadence: 'Fridays at 16:00',
    prompt: 'Create an automation task named "Weekly review": every Friday at 16:00, review what I did in the current workspace this week and list what is still unfinished and what to do first next week; when the workspace is a code repository, look only at my commits this week and the pull requests I opened that were merged this week or are still open. Summarize here only; do not change files in the workspace.',
  },
  {
    id: 'issueScan',
    title: 'Issue scan',
    cadence: 'Weekdays at 10:00',
    prompt: 'Create an automation task named "Issue scan": every weekday at 10:00, scan new issues in the current workspace repository, sort them into bugs, requests, and questions, and flag duplicates and ones that need my reply. Summarize here only; do not reply on GitHub.',
  },
  {
    id: 'pluginCompat',
    title: 'Plugin compatibility check',
    cadence: 'Daily at 10:00',
    prompt: 'Create an automation task named "Plugin compatibility check": every day at 10:00, check whether a new DSH version is available; if so, read its upgrade guide, check whether each non-official or self-made plugin I have installed is affected, and list what to change and how.',
  },
  {
    id: 'topicTracking',
    title: 'Topic and paper tracking',
    cadence: 'Daily at 9:00',
    prompt: 'Create an automation task named "Topic and paper tracking": every day at 9:00, search for new articles and arXiv papers on the topics I follow and list a few key points for each. Before creating it, ask me for the topics, keywords, and sources.',
  },
  {
    id: 'branchCleanup',
    title: 'Branch and worktree cleanup',
    cadence: 'Fridays at 17:00',
    prompt: 'Create an automation task named "Branch and worktree cleanup": every Friday at 17:00, list local branches and worktrees in the current workspace whose pull requests are merged or closed, and delete them only after I confirm.',
  },
  {
    id: 'weather',
    title: 'Weather and travel',
    cadence: 'Daily at 7:30',
    prompt: 'Create an automation task named "Weather and travel": every day at 7:30, tell me the weather in my city for today and the next three days, and call out when I should bring an umbrella, dress warmer, or expect travel disruption. Before creating it, ask me for my city.',
  },
  {
    id: 'workout',
    title: 'Weekly workout plan',
    cadence: 'Sundays at 20:00',
    prompt: "Create an automation task named \"Weekly workout plan\": every Sunday at 20:00, plan my workouts for next week around my goals and the days I can train, without asking me anything when it runs. Before creating it, ask me about my goals, how many days a week I can train, which days I am free, and where I train.",
  },
]
