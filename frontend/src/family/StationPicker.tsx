import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MapPin, Search } from "lucide-react";
import { Button, Field, Input, Modal } from "../components/ui";
import { api } from "../lib/api";
import type { Page } from "../lib/types";

type Station = {
  id: number;
  label: string;
  postcode: string;
  fuels: string[];
};

function StationSearch({ choose }: { choose: (label: string) => void }) {
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [page, setPage] = useState(1);
  const text = query.trim();
  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(text), 250);
    return () => window.clearTimeout(timer);
  }, [text]);
  const result = useQuery({
    queryKey: ["fuel-stations", term, page],
    enabled: term.length >= 2 && term === text,
    queryFn: async () => {
      const params = new URLSearchParams({
        q: term,
        page: String(page),
        page_size: "6",
      });
      return (await api<Page<Station>>(`fuel-stations/?${params}`)).data;
    },
    retry: false,
  });
  const data = term === text ? result.data : undefined;
  return (
    <div className="station-search">
      <Field label="Obec, ulice nebo PSČ" id="station-search">
        <Input
          id="station-search"
          type="search"
          autoComplete="off"
          maxLength={100}
          value={query}
          placeholder="Zadejte alespoň dva znaky"
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(1);
          }}
        />
      </Field>
      {text.length >= 2 && (
        <div role="status" className="muted">
          {text !== term || result.isLoading
            ? "Hledám stanice…"
            : result.isError
              ? "Katalog se nepodařilo načíst. Stanici můžete zadat ručně."
              : data?.count
                ? `Nalezeno stanic: ${data.count}`
                : "Žádná shoda. Zkuste jinou obec nebo PSČ."}
        </div>
      )}
      {data?.results.map((station) => (
        <button
          type="button"
          className="station-result"
          key={station.id}
          onClick={() => choose(station.label)}
        >
          <MapPin size={18} aria-hidden />
          <span>
            {station.label}
            <small>
              {station.postcode} · {station.fuels.join(", ")}
            </small>
          </span>
        </button>
      ))}
      {data && (data.next || data.previous) && (
        <div className="station-pages">
          <Button
            type="button"
            variant="secondary"
            disabled={!data.previous}
            onClick={() => setPage(page - 1)}
          >
            Předchozí
          </Button>
          <span aria-live="polite">
            {page} / {Math.ceil(data.count / 6)}
          </span>
          <Button
            type="button"
            variant="secondary"
            disabled={!data.next}
            onClick={() => setPage(page + 1)}
          >
            Další
          </Button>
        </div>
      )}
    </div>
  );
}

export function StationPicker({
  busy,
  choose,
}: {
  busy: boolean;
  choose: (label: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="station-open"
        disabled={busy}
        onClick={() => setOpen(true)}
      >
        <Search size={16} aria-hidden /> Vyhledat stanici v ČR
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Veřejné stanice v ČR"
        description="Seznam MPO k 4. 11. 2026 uvádí hlavně adresy. Výběrem vložíte adresu do názvu stanice. Změnu uložíte až potvrzením tankování."
      >
        <StationSearch
          choose={(label) => {
            choose(label);
            setOpen(false);
          }}
        />
      </Modal>
    </>
  );
}
