import { Component, type ReactNode } from "react";

interface Props {
  fallback: ReactNode;
  children: ReactNode;
}

/**
 * Contains a render error to one part of the screen, so a single malformed
 * event (from anyone in a room) can't blank the whole app.
 */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("Aether: render failed", error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
