import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import Button from "@/components/common/Button";

describe("Button double-submit protection", () => {
  it("stays disabled when isLoading={true} even if disabled={false} is explicitly passed", () => {
    const onClick = jest.fn();
    render(
      <Button isLoading={true} disabled={false} onClick={onClick}>
        Pay Now
      </Button>
    );

    const btn = screen.getByRole("button");
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("stays disabled when disabled={true} and isLoading={false}", () => {
    const onClick = jest.fn();
    render(
      <Button isLoading={false} disabled={true} onClick={onClick}>
        Submit
      </Button>
    );

    const btn = screen.getByRole("button");
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("fires onClick when enabled and not loading", () => {
    const onClick = jest.fn();
    render(
      <Button isLoading={false} disabled={false} onClick={onClick}>
        Confirm
      </Button>
    );

    const btn = screen.getByRole("button");
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
