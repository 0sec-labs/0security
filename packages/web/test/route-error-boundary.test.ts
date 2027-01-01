import { afterEach, expect, test, vi } from "vitest";
import { RouteErrorBoundary } from "../src/components/route-error-boundary.js";
import { retryFailedRoutes } from "@/pages/lazy-pages";

vi.mock("@/pages/lazy-pages", () => ({ retryFailedRoutes: vi.fn() }));
vi.mock("@/components/state-panel", () => ({ ErrorState: () => null }));
vi.mock("@/lib/crash-reporting", () => ({ reportCrash: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function failedRoute() {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }));
  const boundary = new RouteErrorBoundary({ resetKey: "/new", children: null });
  vi.spyOn(boundary, "setState").mockImplementation(() => {});
  boundary.componentDidMount();
  const error = new Error("Loading chunk failed");
  boundary.state = { error };
  boundary.componentDidCatch(error, {});
  return boundary;
}

test("unmount cancels both the quick and periodic chunk retries", () => {
  const boundary = failedRoute();
  boundary.componentWillUnmount();
  vi.advanceTimersByTime(5000);
  expect(retryFailedRoutes).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("a pending chunk retry cannot reset a later route error", () => {
  const boundary = failedRoute();
  boundary.componentDidUpdate({ resetKey: "/old" });
  boundary.state = { error: new Error("Unrelated render error") };
  boundary.componentDidUpdate({ resetKey: "/new" });
  vi.advanceTimersByTime(400);
  expect(retryFailedRoutes).toHaveBeenCalledTimes(1);
  boundary.componentWillUnmount();
});

test("a mounted route still gets its quick retry", () => {
  const boundary = failedRoute();
  vi.advanceTimersByTime(400);
  expect(retryFailedRoutes).toHaveBeenCalledTimes(1);
  boundary.componentWillUnmount();
});
