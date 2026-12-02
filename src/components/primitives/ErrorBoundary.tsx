import { Component, type ErrorInfo, type ReactNode } from "react";

type ErrorBoundaryProps = {
  children: ReactNode;
};

type ErrorBoundaryState = {
  hasError: boolean;
};

/**
 * Top-level render error boundary. React has no hook equivalent for
 * `getDerivedStateFromError`, so this is the sole class component in the app.
 * Presents a calm recovery screen instead of a white screen or raw stack trace.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Picofolio render error:", error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="errorBoundary" role="alert">
        <div className="errorBoundary__card">
          <div className="eyebrow">Something went wrong</div>
          <h1 className="errorBoundary__title">This view couldn't be rendered.</h1>
          <p className="errorBoundary__body">
            Your portfolio data in local storage is untouched. Reload the page or return to
            Overview to continue.
          </p>
          <div className="errorBoundary__actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => window.location.reload()}
            >
              Reload app
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                this.setState({ hasError: false });
                window.location.assign("/overview");
              }}
            >
              Go to Overview
            </button>
          </div>
        </div>
      </div>
    );
  }
}
