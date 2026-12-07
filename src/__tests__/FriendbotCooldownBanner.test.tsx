// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { FriendbotCooldownBanner } from "../components/stellar/FriendbotCooldownBanner";
import {
  FriendbotService,
  type FriendbotStorage,
} from "../services/friendbot.service";

const VALID_ADDRESS =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

const createMemoryStorage = (): FriendbotStorage => {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
};

const mockResponse = (
  status: number,
  headers?: Record<string, string>
): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => "",
  }) as unknown as Response;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("FriendbotCooldownBanner", () => {
  it("renders nothing when service is idle or funded", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(mockResponse(200));
    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
    });

    const { container } = render(<FriendbotCooldownBanner service={service} />);
    expect(container.firstChild).toBeNull();

    await act(async () => {
      await service.fundAccount(VALID_ADDRESS);
    });
    expect(container.firstChild).toBeNull();
  });

  it("renders live countdown on HTTP 429 and enables retry when countdown expires", async () => {
    vi.useFakeTimers();
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);

    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(429, { "Retry-After": "3" }))
      .mockResolvedValueOnce(mockResponse(200));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
      now: () => Date.now(),
      sleep: async () => {},
    });

    render(<FriendbotCooldownBanner service={service} />);

    await act(async () => {
      await service.fundAccount(VALID_ADDRESS);
    });

    expect(screen.getByTestId("friendbot-cooldown-banner")).toBeInTheDocument();
    expect(screen.getByTestId("friendbot-countdown")).toHaveTextContent(
      "Retry in 3s"
    );
    expect(
      screen.queryByTestId("friendbot-retry-button")
    ).not.toBeInTheDocument();

    // Advance 1 second -> 2s remaining
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("friendbot-countdown")).toHaveTextContent(
      "Retry in 2s"
    );

    // Advance 2 more seconds -> cooldown complete, Retry button appears
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByTestId("friendbot-countdown")).not.toBeInTheDocument();
    const retryBtn = screen.getByTestId("friendbot-retry-button");
    expect(retryBtn).toBeInTheDocument();
    expect(screen.getByTestId("friendbot-status-message")).toHaveTextContent(
      /cooldown complete/i
    );

    // Clicking Retry succeeds and hides the banner
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByTestId("friendbot-cooldown-banner")
    ).not.toBeInTheDocument();
  });

  it("renders error state with manual faucet fallback link and retry action", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(503))
      .mockResolvedValueOnce(mockResponse(200));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
      maxRetries: 0,
      sleep: async () => {},
    });

    render(<FriendbotCooldownBanner service={service} variant="inline" />);

    await act(async () => {
      await service.fundAccount(VALID_ADDRESS);
    });

    expect(screen.getByTestId("friendbot-status-message")).toHaveTextContent(
      /HTTP 503/i
    );
    const fallbackLink = screen.getByTestId("friendbot-fallback-link");
    expect(fallbackLink).toHaveAttribute(
      "href",
      "https://laboratory.stellar.org/#account-creator?network=test"
    );

    const retryBtn = screen.getByTestId("friendbot-retry-button");
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByTestId("friendbot-cooldown-banner")
    ).not.toBeInTheDocument();
  });

  it("allows dismissing the banner via the dismiss button", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(mockResponse(429, { "Retry-After": "30" }));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
    });

    render(<FriendbotCooldownBanner service={service} />);

    await act(async () => {
      await service.fundAccount(VALID_ADDRESS);
    });

    expect(screen.getByTestId("friendbot-cooldown-banner")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("friendbot-dismiss-button"));
    expect(
      screen.queryByTestId("friendbot-cooldown-banner")
    ).not.toBeInTheDocument();
  });
});
