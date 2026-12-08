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
    blurb: "Bikini stills saved in Dress, plus the bikini layer on photo cards.",
  },
  {
    id: "dress",
    href: "/dashboard/gallery/dress",
    label: "Dress",
    blurb: "Cosplay stills, profile dresses, and the top layer on photo cards.",
  },
  {
    id: "models",
    href: "/dashboard/gallery/models",
    label: "Models",
    blurb: "Creator portraits.",
  },
] as const;

export type GallerySectionId = (typeof GALLERY_SECTIONS)[number]["id"];

export function gallerySectionFromPath(pathname: string): GallerySectionId | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  return GALLERY_SECTIONS.find((section) => section.href === path)?.id ?? null;
}
