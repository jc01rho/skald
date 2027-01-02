import { Component, type ErrorInfo, type ReactNode } from 'react'

interface RouteErrorBoundaryProps {
    children: ReactNode
    fallback?: ReactNode
}

interface RouteErrorBoundaryState {
    hasError: boolean
}

export class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
    state: RouteErrorBoundaryState = { hasError: false }

    static getDerivedStateFromError(): RouteErrorBoundaryState {
        return { hasError: true }
    }

    componentDidCatch(error: Error, info: ErrorInfo) {
        console.error('Failed to load route chunk:', error, info.componentStack)
    }

    render() {
        if (!this.state.hasError) {
            return this.props.children
        }

        if (this.props.fallback !== undefined) {
            return this.props.fallback
        }

        return (
            <div className="flex min-h-screen items-center justify-center p-6" role="alert">
                <div className="flex flex-col items-center gap-4 text-center">
                    <p className="text-sm text-muted-foreground">This page could not be loaded.</p>
                    <button
                        type="button"
                        className="rounded-md border px-4 py-2 text-sm hover:bg-accent"
                        onClick={() => window.location.reload()}
                    >
                        Reload
                    </button>
                </div>
            </div>
        )
    }
}
