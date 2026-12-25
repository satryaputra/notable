import { describe, expect, it, vi } from "vitest";
import { applyLayoutToggleSelection } from "./layoutToggleSelection";

describe("applyLayoutToggleSelection", () => {
  it("persists the device-local preference and notifies when layout is uncontrolled", () => {
    const setPrefLayout = vi.fn();
    const onChange = vi.fn();

    applyLayoutToggleSelection("list", {
      onChange,
      setPrefLayout,
    });

    expect(setPrefLayout).toHaveBeenCalledTimes(1);
    expect(setPrefLayout).toHaveBeenCalledWith("list");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("list");
  });

  it("persists the device-local preference when layout is uncontrolled and onChange is omitted", () => {
    const setPrefLayout = vi.fn();

    applyLayoutToggleSelection("cards", { setPrefLayout });

    expect(setPrefLayout).toHaveBeenCalledTimes(1);
    expect(setPrefLayout).toHaveBeenCalledWith("cards");
  });

  it("notifies without writing the preference when layout is controlled", () => {
    const setPrefLayout = vi.fn();
    const onChange = vi.fn();

    applyLayoutToggleSelection("list", {
      layout: "cards",
      onChange,
      setPrefLayout,
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("list");
    expect(setPrefLayout).not.toHaveBeenCalled();
  });

  it("falls back to the preference writer when layout is controlled and onChange is omitted", () => {
    const setPrefLayout = vi.fn();

    applyLayoutToggleSelection("list", {
      layout: "cards",
      setPrefLayout,
    });

    expect(setPrefLayout).toHaveBeenCalledTimes(1);
    expect(setPrefLayout).toHaveBeenCalledWith("list");
  });
});
