import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi } from "vitest";
import * as apiModule from "../lib/api";
import { MonthSummary } from "./MonthSummary";

function setup() {
  const api = vi.spyOn(apiModule, "api").mockImplementation(async (path) => ({
    data: {
      purchases: path.endsWith("2026-12-01")
        ? { amount: "540.00", count: 2, liters: "16.000" }
        : { amount: "0", count: 0, liters: "0" },
    },
    etag: null,
  }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MonthSummary current="2027-01" />
    </QueryClientProvider>,
  );
  return api;
}

it("mění všechny tři hodnoty, zvládne přelom roku a odmítne budoucnost", async () => {
  const api = setup();
  const user = userEvent.setup();
  const next = screen.getByRole("button", { name: "Následující měsíc" });
  expect(next).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Předchozí měsíc" }));
  expect(await screen.findByText("540 Kč")).toBeVisible();
  expect(screen.getByText("2")).toBeVisible();
  expect(screen.getByText("16,0 l")).toBeVisible();
  expect(api).toHaveBeenCalledWith(
    "dashboard/?period=month&anchor_date=2026-12-01",
  );
  await user.click(next);
  expect(await screen.findByText("0 Kč")).toBeVisible();
  expect(next).toBeDisabled();
});

it("vybere konkrétní měsíc v přestupném roce a vrátí se na aktuální", async () => {
  const api = setup();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Vybrat měsíc/ }));
  expect(screen.getByRole("button", { name: "Únor" })).toBeDisabled();
  const year = screen.getByLabelText("Rok přehledu");
  await user.clear(year);
  await user.type(year, "2024");
  await user.click(screen.getByRole("button", { name: "Únor" }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      "dashboard/?period=month&anchor_date=2024-02-01",
    ),
  );
  expect(screen.getByText("Únor 2024")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Tento měsíc" }));
  expect(screen.getByText("Leden 2027")).toBeVisible();
});
