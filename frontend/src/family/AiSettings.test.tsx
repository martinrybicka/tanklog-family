import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import * as apiModule from "../lib/api";
import { AiSettings } from "./AiSettings";
import { ReaderStatus } from "./Reader";

it("správce spustí zkoušku vybraného modelu a kontrolka se přepne", async () => {
  let active = false;
  const api = vi
    .spyOn(apiModule, "api")
    .mockImplementation(async (path, options) => {
      if (options?.method === "POST") active = true;
      return {
        etag: '"codex:1"',
        data:
          path === "ocr/status/"
            ? { state: active ? "active" : "local" }
            : {
                state: active ? "active" : "ready",
                models: ["gpt-test", "gpt-alternate"],
                efforts: {
                  "gpt-test": ["low"],
                  "gpt-alternate": ["low", "high"],
                },
                effort: active ? "high" : "",
                model: active ? "gpt-alternate" : null,
              },
      };
    });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AiSettings />
      <ReaderStatus />
    </QueryClientProvider>,
  );
  await screen.findByText("Lokální OCR");
  await user.selectOptions(
    await screen.findByLabelText("Model pro čtení fotografií"),
    "gpt-alternate",
  );
  const effort = screen.getByLabelText("Přemýšlivost");
  await user.selectOptions(effort, "high");
  await user.selectOptions(
    screen.getByLabelText("Model pro čtení fotografií"),
    "gpt-test",
  );
  expect(effort).toHaveValue("");
  expect(screen.queryByRole("option", { name: "Vysoká" })).toBeNull();
  await user.selectOptions(
    screen.getByLabelText("Model pro čtení fotografií"),
    "gpt-alternate",
  );
  await user.selectOptions(effort, "high");
  await user.click(
    screen.getByRole("button", { name: "Otestovat a zapnout AI" }),
  );
  expect(await screen.findByText("AI připojena")).toBeVisible();
  expect(api).toHaveBeenCalledWith("admin/integrations/codex/", {
    method: "POST",
    body: { action: "enable", model: "gpt-alternate", effort: "high" },
    etag: '"codex:1"',
  });
});

it("při výpadku není v kontrolce žádná volba poskytovatele", async () => {
  vi.spyOn(apiModule, "api").mockResolvedValue({
    etag: null,
    data: { state: "error" },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReaderStatus />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("AI nedostupná")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});
