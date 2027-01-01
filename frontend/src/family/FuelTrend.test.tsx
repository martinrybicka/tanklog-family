import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import * as apiModule from "../lib/api";
import type { Vehicle } from "../lib/types";
import { FuelTrend } from "./FuelTrend";

function setup(measured: boolean) {
  const point = {
    start_date: "2026-01-31",
    end_date: "2026-02-05",
    end_id: "end",
    fuel_type: "PETROL",
    days: 5,
    distance_km: 600,
    liters: "45.000",
  };
  vi.spyOn(apiModule, "api").mockImplementation(async (path) => ({
    data:
      path === "family/settings/"
        ? { default_vehicle_id: "b" }
        : {
            purchases: [{ ...point, purchased_l_100km: "7.500000" }],
            measurements: measured
              ? [{ ...point, consumption_l_100km: "7.500000" }]
              : [],
            reasons: [],
          },
    etag: null,
  }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <FuelTrend
          cars={
            [
              { id: "a", name: "První" },
              { id: "b", name: "Rodinné" },
            ] as Vehicle[]
          }
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("ukáže spotřebu mezi plnými nádržemi, data, kilometry a odkaz na správnou účtenku", async () => {
  setup(true);
  const detail = await screen.findByRole("link", { name: /Detail tankování/ });
  expect(detail).toHaveAttribute("href", "/historie/end");
  expect(screen.getByRole("button", { name: "Spotřeba" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(screen.getByText("7,50")).toBeVisible();
  expect(screen.getByText("5 dní")).toBeVisible();
  expect(screen.getByText("600 km")).toBeVisible();
  expect(screen.getByLabelText("Auto pro graf spotřeby")).toHaveValue("b");
  expect(apiModule.api).toHaveBeenCalledWith("vehicles/b/fuel-trend/");
});

it("bez plné nádrže oddělí přepočet nákupu a umožní přepnutí na litry", async () => {
  setup(false);
  const user = userEvent.setup();
  expect(
    await screen.findByRole("button", { name: "Nákup na 100 km" }),
  ).toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: "Spotřeba" }));
  expect(screen.getByText(/dvě tankování do plné/)).toBeVisible();
  expect(screen.queryByText("7,50")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Litry" }));
  expect(screen.getByText("45,00")).toBeVisible();
});
