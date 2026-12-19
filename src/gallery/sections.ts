export const GALLERY_SECTIONS = [
  {
    id: "background",
    href: "/dashboard/gallery/background",
    label: "Background",
    blurb: "Scene stills for each theme.",
  },
  {
    id: "biquini",
    href: "/dashboard/gallery/biquini",
    label: "Biquini",
    blurb: "Swimsuit references for each theme. Not tied to a girl.",
  },
  {
    id: "dress",
    href: "/dashboard/gallery/dress",
    label: "Dress",
    blurb: "Costume references for each theme. Not tied to a girl.",
  },
  {
    id: "influencers",
    href: "/dashboard/gallery/influencers",
    label: "Influencers",
    blurb: "Select an influencer and see every still saved for her.",
  },
  {
    id: "models",
    href: "/dashboard/gallery/models",
    label: "Models Queue",
    blurb: "Who is in line to be made this season.",
  },
] as const;

export type GallerySectionId = (typeof GALLERY_SECTIONS)[number]["id"];

export function gallerySectionFromPath(pathname: string): GallerySectionId | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  return GALLERY_SECTIONS.find((section) => section.href === path)?.id ?? null;
}
