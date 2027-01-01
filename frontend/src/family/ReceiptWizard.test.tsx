import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import * as apiModule from "../lib/api";
import { ReceiptWizard } from "./ReceiptWizard";

function setup(startWithPhoto = false) {
  const api = vi.spyOn(apiModule, "api").mockImplementation(async (path) => {
    if (path.startsWith("vehicles/"))
      return {
        data: {
          next: null,
          results: [
            {
              id: "car",
              name: "Auto",
              fuel_type: "PETROL",
              permissions: { create_refueling: true },
            },
          ],
        },
        etag: null,
      };
    if (path.startsWith("fuel-stations/?"))
      return {
        data: {
          count: 1,
          next: null,
          previous: null,
          results: [
            {
              id: 1,
              label: "Žďár · Hlavní 5",
              postcode: "123 45",
              fuels: ["Benzín", "Nafta"],
            },
          ],
        },
        etag: null,
      };
    if (path === "family/settings/")
      return { data: { default_vehicle_id: "car" }, etag: null };
    if (path.endsWith("complete/"))
      return {
        data: { id: "saved", total_amount: "1563.45", liters: "42.37" },
        etag: null,
      };
    if (path === "family/receipts/")
      return {
        data: { id: "draft", vehicle_id: "car", suggestions: {} },
        etag: '"upload:1"',
      };
    return {
      data: {
        id: "draft",
        vehicle_id: "car",
        result_id: null,
        preview_url: "/preview/",
        suggestions: {
          date: { value: "2025-01-17" },
          liters: { value: "42.37" },
          total_amount: { value: "1563.45" },
          fuel_type: { value: "PETROL" },
          station_code: { value: "OTHER" },
          station_custom_name: { value: "PetrolFlex" },
        },
      },
      etag: '"draft:1"',
    };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter
        initialEntries={[startWithPhoto ? "/uctenka" : "/uctenka?draft=draft"]}
      >
        <ReceiptWizard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return api;
}

it("předvyplní z OCR palivo i název stanice a odešle je při potvrzení", async () => {
  const api = setup();
  const user = userEvent.setup();
  expect(await screen.findByLabelText("Druh paliva")).toHaveValue("PETROL");
  expect(screen.getByLabelText("Čerpací stanice", { exact: true })).toHaveValue(
    "OTHER",
  );
  expect(screen.getByLabelText("Název čerpací stanice")).toHaveValue(
    "PetrolFlex",
  );
  await user.click(screen.getByRole("button", { name: "Potvrdit a uložit" }));
  await screen.findByRole("heading", { name: "Hotovo. Šťastnou cestu!" });
  expect(api).toHaveBeenCalledWith(
    "family/receipts/draft/complete/",
    expect.objectContaining({
      method: "POST",
      body: expect.objectContaining({
        fuel_type: "PETROL",
        station_code: "OTHER",
        station_custom_name: "PetrolFlex",
      }),
    }),
  );
});

it("dovolí opravit OCR a při volbě řetězce neposílá starý vlastní název", async () => {
  const api = setup();
  const user = userEvent.setup();
  await user.selectOptions(
    await screen.findByLabelText("Druh paliva"),
    "DIESEL",
  );
  await user.selectOptions(
    screen.getByLabelText("Čerpací stanice", { exact: true }),
    "SHELL",
  );
  expect(
    screen.queryByLabelText("Název čerpací stanice"),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Potvrdit a uložit" }));
  await screen.findByRole("heading", { name: "Hotovo. Šťastnou cestu!" });
  expect(api).toHaveBeenCalledWith(
    "family/receipts/draft/complete/",
    expect.objectContaining({
      body: expect.objectContaining({
        fuel_type: "DIESEL",
        station_code: "SHELL",
        station_custom_name: "",
      }),
    }),
  );
});

it("po vyfocení automaticky nahraje fotku, spustí OCR a vyplní návrhy", async () => {
  const api = setup(true);
  await userEvent
    .setup()
    .upload(
      await screen.findByLabelText(/Vyfotit účtenku JPG/),
      new File(["fotka"], "uctenka.jpg", { type: "image/jpeg" }),
    );
  expect(await screen.findByLabelText("Natankováno (l)")).toHaveValue("42.37");
  expect(screen.getByLabelText("Zaplaceno (Kč)")).toHaveValue("1563.45");
  expect(screen.getByLabelText("Druh paliva")).toHaveValue("PETROL");
  expect(screen.getByLabelText("Název čerpací stanice")).toHaveValue(
    "PetrolFlex",
  );
  expect(
    api.mock.calls.filter(([path]) => path === "family/receipts/"),
  ).toHaveLength(1);
  expect(api).toHaveBeenCalledWith(
    "family/receipts/draft/recognize/",
    expect.objectContaining({ method: "POST", etag: '"upload:1"' }),
  );
});

it("nové čtení zachová ruční opravu a plnou nádrž", async () => {
  setup();
  const user = userEvent.setup();
  const liters = await screen.findByLabelText("Natankováno (l)");
  await user.clear(liters);
  await user.type(liters, "38,5");
  const full = screen.getByRole("checkbox", { name: /Natankováno do plné/ });
  await user.click(full);
  await user.click(screen.getByRole("button", { name: "Přečíst znovu" }));
  expect(liters).toHaveValue("38,5");
  expect(full).toBeChecked();
});

it("při čtení tachometru nechá původní stav až do potvrzení a nezmění účtenku", async () => {
  const api = setup();
  const user = userEvent.setup();
  const meter = await screen.findByLabelText("Tachometr (km)");
  await user.type(meter, "22000");
  api.mockResolvedValueOnce({
    data: { odometer_km: "22100", engine: "Codex" },
    etag: null,
  });
  await user.upload(
    screen.getByLabelText("Vyfotit tachometr"),
    new File(["test"], "odo.jpg", { type: "image/jpeg" }),
  );
  const apply = await screen.findByRole("button", {
    name: /Použít 22\s100 km/,
  });
  expect(meter).toHaveValue("22000");
  await user.click(apply);
  expect(meter).toHaveValue("22100");
  expect(screen.getByLabelText("Natankováno (l)")).toHaveValue("42.37");
  expect(api).toHaveBeenCalledWith(
    "family/odometer/",
    expect.objectContaining({ method: "POST", body: expect.any(FormData) }),
  );
});

it("vyhledání stanice nemění OCR ani neukládá tankování bez potvrzení", async () => {
  const api = setup();
  const user = userEvent.setup();
  const name = await screen.findByLabelText("Název čerpací stanice");
  const open = screen.getByRole("button", { name: "Vyhledat stanici v ČR" });
  await user.click(open);
  await user.type(screen.getByLabelText("Obec, ulice nebo PSČ"), "zdar{Enter}");
  const choice = await screen.findByRole("button", { name: /Žďár · Hlavní 5/ });
  expect(name).toHaveValue("PetrolFlex");
  await user.click(choice);
  expect(name).toHaveValue("Žďár · Hlavní 5");
  expect(screen.getByLabelText("Druh paliva")).toHaveValue("PETROL");
  expect(api.mock.calls.some(([path]) => path.endsWith("complete/"))).toBe(
    false,
  );
  await user.click(open);
  await user.keyboard("{Escape}");
  expect(name).toHaveValue("Žďár · Hlavní 5");
});
