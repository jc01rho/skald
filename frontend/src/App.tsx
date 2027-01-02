import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useAuthStore } from '@/stores/authStore'
import { SignupFlowStep } from '@/components/SignupFlowStep'
import { privateRoutes } from '@/routes'
import { useUpgradePromptStore } from '@/stores/upgradePromptStore'
import { RouteErrorBoundary } from '@/components/RouteErrorBoundary'
import { isLicensedDeploy } from '@/config'
import '@/index.css'

const LoginPage = lazy(() => import('@/pages/LoginPage').then((m) => ({ default: m.LoginPage })))
const ForgotPasswordPage = lazy(() =>
    import('@/pages/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage }))
)
const ResetPasswordPage = lazy(() =>
    import('@/pages/ResetPasswordPage').then((m) => ({ default: m.ResetPasswordPage }))
)
const SignupFlow = lazy(() => import('@/components/SignupFlow').then((m) => ({ default: m.SignupFlow })))
const UpgradePromptDialog = lazy(() =>
    import('@/components/Subscription/UpgradePromptDialog').then((m) => ({ default: m.UpgradePromptDialog }))
)
const PublicChatPage = lazy(() => import('@/pages/PublicChatPage').then((m) => ({ default: m.PublicChatPage })))
const PublicWikiGraphPage = lazy(() =>
    import('@/pages/PublicWikiGraphPage').then((m) => ({ default: m.PublicWikiGraphPage }))
)
const PublicMemosPage = lazy(() => import('@/pages/PublicMemosPage').then((m) => ({ default: m.PublicMemosPage })))
const PublicSubmitMemoPage = lazy(() =>
    import('@/pages/PublicSubmitMemoPage').then((m) => ({ default: m.PublicSubmitMemoPage }))
)

const PrivateRoute = ({ children }: { children: React.ReactNode }) => {
    const isAuthenticated = useAuthStore((state) => state.isAuthenticated)
    const user = useAuthStore((state) => state.user)

    if (!isAuthenticated) {
        return <Navigate to="/login" />
    }

    if (isAuthenticated && !user?.email_verified) {
        return <Navigate to="/verify-email" />
    }

    if (isAuthenticated && user?.email_verified && !user?.name) {
        return <Navigate to="/complete-profile" />
    }

    if (isAuthenticated && user?.email_verified && user?.name && !user?.default_organization) {
        return <Navigate to="/create-organization" />
    }

    return children
}

const PublicRoute = ({ children }: { children: React.ReactNode }) => {
    const isAuthenticated = useAuthStore((state) => state.isAuthenticated)
    return isAuthenticated ? <Navigate to="/" /> : children
}

const routeFallback = (
    <div className="flex min-h-screen items-center justify-center" role="status" aria-live="polite">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground" />
    </div>
)

function App() {
    const initializeAuth = useAuthStore((state) => state.initializeAuth)
    const firstLoad = useAuthStore((state) => state.firstLoad)
    const { open, message, currentUsage, limit, hidePrompt } = useUpgradePromptStore()
    const [upgradeDialogMounted, setUpgradeDialogMounted] = useState(false)

    useEffect(() => {
        initializeAuth()
    }, [initializeAuth])

    useEffect(() => {
        if (open) {
            setUpgradeDialogMounted(true)
        }
    }, [open])

    if (firstLoad) {
        return null
    }

    // TODO: add catch-all route
    return (
        <Router>
            <RouteErrorBoundary>
                <Suspense fallback={routeFallback}>
                    <Routes>
                <Route
                    path="/login"
                    element={
                        <PublicRoute>
                            <LoginPage />
                        </PublicRoute>
                    }
                />
                <Route
                    path="/forgot-password"
                    element={
                        <PublicRoute>
                            <ForgotPasswordPage />
                        </PublicRoute>
                    }
                />
                <Route path="/reset-password" element={<ResetPasswordPage />} />
                <Route path="/signup" element={<SignupFlow currentStep={SignupFlowStep.Signup} />} />
                <Route path="/verify-email" element={<SignupFlow currentStep={SignupFlowStep.VerifyEmail} />} />
                <Route path="/complete-profile" element={<SignupFlow currentStep={SignupFlowStep.CompleteProfile} />} />
                <Route
                    path="/create-organization"
                    element={<SignupFlow currentStep={SignupFlowStep.CreateOrganization} />}
                />
                <Route
                    path="/self-hosted-welcome"
                    element={<SignupFlow currentStep={SignupFlowStep.SelfHostedWelcome} />}
                />
                <Route path="/public/memos/:projectUuid" element={<PublicMemosPage />} />
                <Route path="/public/memos/:projectUuid/submit" element={<PublicSubmitMemoPage />} />
                <Route path="/projects/memos/:projectUuid" element={<PublicMemosPage />} />
                <Route path="/projects/memos/:projectUuid/submit" element={<PublicSubmitMemoPage />} />
                {isLicensedDeploy && <Route path="/public_chat/:slug" element={<PublicChatPage />} />}
                <Route path="/public/wiki/:slug/pages/:pageSlug" element={<PublicWikiGraphPage />} />
                <Route path="/public/wiki/:slug" element={<PublicWikiGraphPage />} />
                {privateRoutes.map((route) => (
                    <Route
                        key={route.path}
                        path={route.path}
                        element={<PrivateRoute>{route.component()}</PrivateRoute>}
                    />
                ))}
                    </Routes>
                </Suspense>
            </RouteErrorBoundary>
            {upgradeDialogMounted && (
                <RouteErrorBoundary fallback={null}>
                    <Suspense fallback={null}>
                        <UpgradePromptDialog
                            open={open}
                            onOpenChange={hidePrompt}
                            message={message}
                            currentUsage={currentUsage}
                            limit={limit}
                        />
                    </Suspense>
                </RouteErrorBoundary>
            )}
        </Router>
    )
}

export default App
