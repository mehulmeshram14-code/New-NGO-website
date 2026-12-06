"use client";

import { useState } from "react";
import Image from "next/image";
import { ChevronDown, ShieldCheck } from "lucide-react";
import type { Beneficiary } from "@/data/hungerFreeCampaign";
import { cn } from "@/components/ui/Button";

/*
 * Bento gallery of beneficiary photos. Tiles repeat in a cycle of 8 that fills
 * exactly 4 rows on desktop (4 columns) and 6 rows on phones (2 columns), so the
 * collapsed view (first 8) and the full view never leave holes.
 */
const TILE: Record<number, { tile: string; sizes: string }> = {
  0: { tile: "col-span-2 row-span-2", sizes: "(min-width: 768px) 50vw, 100vw" }, // feature
  1: { tile: "md:row-span-2", sizes: "(min-width: 768px) 25vw, 50vw" }, // tall
  2: { tile: "", sizes: "(min-width: 768px) 25vw, 50vw" },
  3: { tile: "", sizes: "(min-width: 768px) 25vw, 50vw" },
  4: { tile: "md:col-span-2", sizes: "(min-width: 768px) 50vw, 50vw" }, // wide
  5: { tile: "md:row-span-2", sizes: "(min-width: 768px) 25vw, 50vw" },
  6: { tile: "md:row-span-2", sizes: "(min-width: 768px) 25vw, 50vw" },
  7: { tile: "col-span-2", sizes: "(min-width: 768px) 50vw, 100vw" }, // wide
};

const INITIAL_COUNT = 8;

function Tile({ photo, index }: { photo: Beneficiary; index: number }) {
  const { tile, sizes } = TILE[index % 8];
  const displayName = photo.name ?? photo.label;
  const featured = index % 8 === 0;
  // Photos are portraits: wide tiles show a horizontal band, so frame it lower to keep faces in.
  const framing = index % 8 === 7 ? "object-[center_42%]" : index % 8 === 4 ? "object-[center_25%] md:object-[center_42%]" : "object-[center_25%]";

  return (
    <figure
      onContextMenu={(e) => e.preventDefault()}
      className={cn("group relative overflow-hidden rounded-3xl bg-primary-green shadow-sm select-none", tile)}
    >
      <Image
        src={photo.src}
        alt={`${displayName}, DeepRoots Foundation beneficiary`}
        fill
        draggable={false}
        sizes={sizes}
        className={cn("pointer-events-none object-cover transition-transform duration-700 group-hover:scale-105", framing)}
      />

      {/* Watermark: these are real beneficiaries, discourage reuse of their photos. */}
      <svg className="pointer-events-none absolute inset-0 h-full w-full opacity-25" aria-hidden="true">
        <defs>
          <pattern id={`bento-wm-${photo.id}`} width="170" height="110" patternUnits="userSpaceOnUse" patternTransform="rotate(-30)">
            <text x="10" y="35" fill="white" fontSize="10" fontWeight="800" letterSpacing="1.5" fontFamily="sans-serif">
              DEEPROOTS FOUNDATION
            </text>
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#bento-wm-${photo.id})`} />
      </svg>

      {featured && (
        <span className="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-black/50 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-white backdrop-blur-sm">
          <ShieldCheck className="h-3.5 w-3.5 text-accent-gold-light" /> Field record
        </span>
      )}

      <figcaption className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/40 to-transparent p-3 pt-10 text-white sm:p-4 sm:pt-12">
        <div className="flex items-end justify-between gap-2">
          <span className={cn("font-bold leading-tight", featured ? "text-base sm:text-xl" : "text-xs sm:text-sm")}>
            {displayName}
          </span>
          {photo.age && (
            <span className="shrink-0 rounded-full bg-accent-gold-deep px-2 py-0.5 text-[10px] font-bold text-white">
              Age {photo.age}
            </span>
          )}
        </div>
        {photo.name && (
          <p className="mt-0.5 hidden truncate text-xs text-white/70 sm:block">{photo.label}</p>
        )}
      </figcaption>
    </figure>
  );
}

export function BeneficiaryGallery({ photos }: { photos: Beneficiary[] }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? photos : photos.slice(0, INITIAL_COUNT);
  const hiddenCount = photos.length - INITIAL_COUNT;

  return (
    <div>
      <div className="grid grid-flow-row-dense auto-rows-[150px] grid-cols-2 gap-3 sm:auto-rows-[200px] md:auto-rows-[180px] md:grid-cols-4 md:gap-4 lg:auto-rows-[210px]">
        {shown.map((photo, index) => (
          <Tile key={photo.id} photo={photo} index={index} />
        ))}
      </div>

      {hiddenCount > 0 && (
        <div className="mt-8 text-center">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="inline-flex items-center gap-2 rounded-full border border-primary-green px-6 py-3 text-sm font-bold text-primary-green transition-colors hover:bg-primary-green hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-green focus-visible:ring-offset-2"
          >
            {expanded ? "Show fewer" : `See all ${photos.length} faces`}
            <ChevronDown className={cn("h-4 w-4 transition-transform", expanded && "rotate-180")} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
