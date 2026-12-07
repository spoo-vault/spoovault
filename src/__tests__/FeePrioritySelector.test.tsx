// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { FeePrioritySelector } from "../components/stellar/FeePrioritySelector";
import {
  estimateAllPriorityFees,
  parseFeeStats,
  createFallbackFeeStats,
} from "../utils/stellarFee";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const buildSampleEstimates = (overrides?: {
  capacityUsage?: number;
  p50?: string;
  p90?: string;
  p95?: string;
  maxFeeCapStroops?: number;
}) => {
  const stats = parseFeeStats({
    last_ledger: "100",
    last_ledger_base_fee: "100",
    ledger_capacity_usage: String(overrides?.capacityUsage ?? 0.3),
    fee_charged: {
      min: "100",
      mode: overrides?.p50 ?? "150",
      max: "5000",
      p10: "100",
      p20: "100",
      p30: "100",
      p40: "150",
      p50: overrides?.p50 ?? "150",
      p60: "150",
      p70: "200",
      p80: "300",
      p90: overrides?.p90 ?? "400",
      p95: overrides?.p95 ?? "800",
      p99: "2000",
    },
    max_fee: {
      min: "100",
      mode: "150",
      max: "5000",
      p10: "100",
      p20: "100",
      p30: "100",
      p40: "150",
      p50: "150",
      p60: "150",
      p70: "200",
      p80: "300",
      p90: "400",
      p95: "800",
      p99: "2000",
    },
  });

  return estimateAllPriorityFees(stats, {
    maxFeeCapStroops: overrides?.maxFeeCapStroops,
  });
};

describe("FeePrioritySelector", () => {
  it("renders slow, normal, and fast priority options with stroops estimates", () => {
    const estimates = buildSampleEstimates();
    const onChange = vi.fn();

    render(
      <FeePrioritySelector
        value="normal"
        onChange={onChange}
        estimates={estimates}
      />
    );

    expect(screen.getByTestId("priority-option-slow")).toHaveAttribute(
      "aria-checked",
      "false"
    );
    expect(screen.getByTestId("priority-option-normal")).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.getByTestId("priority-option-fast")).toHaveAttribute(
      "aria-checked",
      "false"
    );

    expect(screen.getByTestId("priority-fee-slow")).toHaveTextContent(
      `${estimates.slow.feeStroops.toLocaleString()} stroops`
    );
    expect(screen.getByTestId("priority-fee-normal")).toHaveTextContent(
      `${estimates.normal.feeStroops.toLocaleString()} stroops`
    );
    expect(screen.getByTestId("priority-fee-fast")).toHaveTextContent(
      `${estimates.fast.feeStroops.toLocaleString()} stroops`
    );
    expect(screen.getByTestId("capacity-usage")).toHaveTextContent(
      "Ledger 30% full"
    );
  });

  it("calls onChange when the user selects another priority tier", () => {
    const estimates = buildSampleEstimates();
    const onChange = vi.fn();

    render(
      <FeePrioritySelector
        value="normal"
        onChange={onChange}
        estimates={estimates}
      />
    );

    fireEvent.click(screen.getByTestId("priority-option-fast"));
    expect(onChange).toHaveBeenCalledWith("fast");

    fireEvent.click(screen.getByTestId("priority-option-slow"));
    expect(onChange).toHaveBeenCalledWith("slow");
  });

  it("shows Surge Pricing badge under congested ledger conditions", () => {
    const estimates = buildSampleEstimates({
      capacityUsage: 0.96,
      p50: "2000",
      p90: "8000",
      p95: "15000",
    });

    render(
      <FeePrioritySelector
        value="fast"
        onChange={vi.fn()}
        estimates={estimates}
      />
    );

    expect(screen.getByTestId("congestion-badge")).toHaveTextContent(
      "Surge Pricing"
    );
    expect(screen.getByTestId("capacity-usage")).toHaveTextContent(
      "Ledger 96% full"
    );
  });

  it("displays fallback notice when Horizon is unreachable", () => {
    const fallbackEstimates = estimateAllPriorityFees(createFallbackFeeStats());

    render(
      <FeePrioritySelector
        value="normal"
        onChange={vi.fn()}
        estimates={fallbackEstimates}
      />
    );

    expect(screen.getByTestId("fallback-fee-notice")).toBeInTheDocument();
  });

  it("displays cap notice when the selected tier hits maxFeeCapStroops", () => {
    const cappedEstimates = buildSampleEstimates({
      capacityUsage: 0.95,
      p50: "5000",
      p90: "20000",
      p95: "50000",
      maxFeeCapStroops: 1000,
    });

    render(
      <FeePrioritySelector
        value="fast"
        onChange={vi.fn()}
        estimates={cappedEstimates}
      />
    );

    expect(screen.getByTestId("capped-fee-notice")).toHaveTextContent(
      "1,000 stroops"
    );
  });

  it("invokes onRefresh when the refresh button is clicked", () => {
    const estimates = buildSampleEstimates();
    const onRefresh = vi.fn();

    render(
      <FeePrioritySelector
        value="normal"
        onChange={vi.fn()}
        estimates={estimates}
        onRefresh={onRefresh}
      />
    );

    fireEvent.click(screen.getByTestId("refresh-fee-stats"));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
