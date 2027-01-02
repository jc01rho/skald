import { lazy } from 'react'
import { Navigate } from 'react-router-dom'
import { isSelfHostedDeploy } from '@/config'

const GettingStartedPage = lazy(() =>
    import('@/pages/GettingStartedPage').then((m) => ({ default: m.GettingStartedPage }))
)
const OnboardingWizard = lazy(() =>
    import('@/components/GettingStarted/OnboardingWizard').then((m) => ({ default: m.OnboardingWizard }))
)
const OrganizationPage = lazy(() => import('@/pages/OrganizationPage').then((m) => ({ default: m.OrganizationPage })))
const ProjectSettingsPage = lazy(() =>
    import('@/pages/ProjectSettingsPage').then((m) => ({ default: m.ProjectSettingsPage }))
)
const MemosPage = lazy(() => import('@/pages/MemosPage').then((m) => ({ default: m.MemosPage })))
const MemoSubmissionsPage = lazy(() =>
    import('@/pages/MemoSubmissionsPage').then((m) => ({ default: m.MemoSubmissionsPage }))
)
const ChatsPage = lazy(() => import('@/pages/ChatsPage').then((m) => ({ default: m.ChatsPage })))
const PlaygroundChatPage = lazy(() =>
    import('@/pages/PlaygroundChatPage').then((m) => ({ default: m.PlaygroundChatPage }))
)
const PlaygroundSearchPage = lazy(() =>
    import('@/pages/PlaygroundSearchPage').then((m) => ({ default: m.PlaygroundSearchPage }))
)
const ExperimentsPage = lazy(() => import('@/pages/ExperimentsPage').then((m) => ({ default: m.ExperimentsPage })))
const DatasetsPage = lazy(() => import('@/pages/DatasetsPage').then((m) => ({ default: m.DatasetsPage })))
const AdminPage = lazy(() => import('@/pages/AdminPage').then((m) => ({ default: m.AdminPage })))
const SubscriptionPage = lazy(() =>
    import('@/pages/SubscriptionPage').then((m) => ({ default: m.SubscriptionPage }))
)

const RootRedirect = () => {
    return <Navigate to="/projects/get-started" />
}

const defaultRoutes = [
    { path: '/', component: RootRedirect },
    { path: '/projects/get-started', component: () => <GettingStartedPage /> },
    { path: '/projects/:uuid/get-started', component: () => <GettingStartedPage /> },
    { path: '/onboarding', component: () => <OnboardingWizard /> },
    { path: '/organization', component: () => <OrganizationPage /> },
    { path: '/projects/:uuid/settings', component: () => <ProjectSettingsPage /> },
    { path: '/projects/:uuid/memos', component: () => <MemosPage /> },
    { path: '/projects/:uuid/memos/:memoUuid', component: () => <MemosPage /> },
    { path: '/projects/:uuid/memo-submissions', component: () => <MemoSubmissionsPage /> },
    { path: '/projects/:uuid/chats', component: () => <ChatsPage /> },
    { path: '/projects/:uuid/playground/chat', component: () => <PlaygroundChatPage /> },
    { path: '/projects/:uuid/playground/search', component: () => <PlaygroundSearchPage /> },
    { path: '/projects/:uuid/evaluate/experiments', component: () => <ExperimentsPage /> },
    { path: '/projects/:uuid/evaluate/datasets', component: () => <DatasetsPage /> },
    { path: '/admin', component: () => <AdminPage /> },
]

const cloudRoutes = [{ path: '/organization/subscription', component: () => <SubscriptionPage /> }]

export const privateRoutes = isSelfHostedDeploy ? [...defaultRoutes] : [...defaultRoutes, ...cloudRoutes]
