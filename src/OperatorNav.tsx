import { ChevronDown, Menu } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { GALLERY_SECTIONS } from "./gallery/sections";
import { operatorLogout } from "./shared/api";

const LINKS = [
  { href: "/", label: "Home" },
  { href: "/dashboard/users", label: "Users" },
  { href: "/dashboard/ai-models", label: "AI models" },
  { href: "/dashboard/video-flow", label: "Flow" },
] as const;

const GALLERY_LINKS = GALLERY_SECTIONS.map((section) => ({
  href: section.href,
  label: section.label,
}));

const GAME_LINKS = [
  { href: "/dashboard/seasons", label: "Seasons" },
  { href: "/dashboard/themes", label: "Themes" },
  { href: "/dashboard/packs", label: "Packs" },
  { href: "/symbols", label: "Symbols" },
  { href: "/game", label: "Play" },
] as const;

const ALL_LINKS = [...LINKS, ...GALLERY_LINKS, ...GAME_LINKS];

function currentHref(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/" || path === "/dashboard/models") return "/";
  if (path === "/game") return "/game";
  if (path === "/symbols" || path === "/dashboard/symbols") return "/symbols";
  if (path === "/dashboard/seasons" || path === "/dashboard/sessions") return "/dashboard/seasons";
  if (
    path === "/video-flow" ||
    path.startsWith("/dashboard/video-flow") ||
    path === "/picture-flow" ||
    path.startsWith("/dashboard/picture-flow")
  ) {
    return "/dashboard/video-flow";
  }
  const match = ALL_LINKS.find(
    (link) => link.href !== "/" && (path === link.href || path.startsWith(`${link.href}/`)),
  );
  return match?.href ?? null;
}

function signOut() {
  void operatorLogout().finally(() => {
    window.location.assign("/dashboard/login");
  });
}

export function OperatorFrame({ children }: { children: ReactNode }) {
  return (
    <div className="operator-frame">
      <OperatorNav />
      {children}
    </div>
  );
}

type DropdownLink = { href: string; label: string };

function NavDropdown({
  id,
  label,
  links,
  active,
}: {
  id: string;
  label: string;
  links: readonly DropdownLink[];
  active: string | null;
}) {
  const sectionActive = links.some((link) => link.href === active);
  return (
    <li className="nav-dropdown">
      <button
        className="dropdown-trigger"
        type="button"
        aria-expanded="false"
        aria-controls={id}
        popoverTarget={id}
      >
        {label}
        <ChevronDown aria-hidden="true" size={14} strokeWidth={2.25} />
      </button>
      <ul id={id} className={`dropdown-list${sectionActive ? " has-current" : ""}`}>
        {links.map((link) => (
          <li key={link.href}>
            <a href={link.href} aria-current={active === link.href ? "page" : undefined}>
              {link.label}
            </a>
          </li>
        ))}
      </ul>
    </li>
  );
}

export function OperatorNav() {
  const headerRef = useRef<HTMLElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const active = currentHref(window.location.pathname);

  useLayoutEffect(() => {
    const header = headerRef.current;
    const inner = innerRef.current;
    const menu = menuRef.current;
    if (!header || !inner || !menu) return;

    const dropdowns = [...menu.querySelectorAll<HTMLLIElement>(":scope > .nav-dropdown")].flatMap(
      (item) => {
        const trigger = item.querySelector<HTMLButtonElement>(":scope > .dropdown-trigger");
        const submenu = item.querySelector<HTMLUListElement>(":scope > .dropdown-list");
        if (!trigger || !submenu) return [];
        return [{ item, trigger, submenu, previewed: false }];
      },
    );

    const popoverOk = Object.hasOwn(HTMLElement.prototype, "popover");
    const canHover = window.matchMedia("(hover: hover)");
    let lastWidth = 0;
    let layoutWide: boolean | null = null;

    const syncSubmenu = (wide: boolean) => {
      if (layoutWide === wide) return;
      layoutWide = wide;
      for (const drop of dropdowns) {
        drop.previewed = false;
        if (wide && popoverOk) {
          drop.submenu.setAttribute("popover", "auto");
          drop.submenu.hidden = false;
        } else {
          drop.submenu.removeAttribute("popover");
          drop.submenu.hidden = true;
        }
        drop.trigger.setAttribute("aria-expanded", "false");
      }
    };

    const sync = () => {
      const wasOpen = popoverOk && menu.matches(":popover-open");
      header.classList.add("is-measuring");
      header.classList.add("is-wide");
      if (popoverOk) menu.removeAttribute("popover");
      const fits = inner.scrollWidth <= inner.clientWidth + 1;
      header.classList.toggle("is-wide", fits);
      if (!popoverOk) {
        menu.classList.remove("is-open");
      } else if (fits) {
        menu.removeAttribute("popover");
      } else {
        menu.setAttribute("popover", "auto");
        if (wasOpen) {
          try {
            menu.showPopover();
          } catch {
            // Already open, or the popover API rejected the call.
          }
        }
      }
      syncSubmenu(fits);
      lastWidth = header.clientWidth;
      requestAnimationFrame(() => header.classList.remove("is-measuring"));
    };

    const onResize = () => {
      const wide = header.classList.contains("is-wide");
      const width = header.clientWidth;
      if (!wide && width <= lastWidth) return;
      sync();
    };

    const cleanups: Array<() => void> = [];
    for (const drop of dropdowns) {
      const { item, trigger, submenu } = drop;

      const onToggle = (event: ToggleEvent) => {
        if (!submenu.hasAttribute("popover")) return;
        trigger.setAttribute("aria-expanded", event.newState === "open" ? "true" : "false");
      };

      const onTriggerClick = (event: MouseEvent) => {
        if (!header.classList.contains("is-wide")) {
          event.preventDefault();
          const open = submenu.hidden;
          submenu.hidden = !open;
          trigger.setAttribute("aria-expanded", open ? "true" : "false");
          return;
        }
        if (!drop.previewed) return;
        drop.previewed = false;
        event.preventDefault();
      };

      const onPointerEnter = (event: PointerEvent) => {
        if (!header.classList.contains("is-wide") || !submenu.hasAttribute("popover")) return;
        if (!canHover.matches || event.pointerType === "touch") return;
        drop.previewed = true;
        const show = submenu.showPopover as (options?: { source?: HTMLElement }) => void;
        show.call(submenu, { source: trigger });
      };

      const onPointerLeave = (event: PointerEvent) => {
        if (!drop.previewed) return;
        const next = event.relatedTarget;
        if (next instanceof Node && (item.contains(next) || submenu.contains(next))) return;
        drop.previewed = false;
        if (submenu.matches(":popover-open")) submenu.hidePopover();
      };

      const onFocusOut = (event: FocusEvent) => {
        if (!header.classList.contains("is-wide")) return;
        const next = event.relatedTarget;
        if (!(next instanceof Node) || item.contains(next) || submenu.contains(next)) return;
        drop.previewed = false;
        if (submenu.matches(":popover-open")) submenu.hidePopover();
      };

      const onSubmenuClick = (event: MouseEvent) => {
        const target = event.target;
        if (!(target instanceof Element) || !target.closest("a")) return;
        drop.previewed = false;
        if (submenu.hasAttribute("popover")) {
          if (submenu.matches(":popover-open")) submenu.hidePopover();
        } else {
          submenu.hidden = true;
          trigger.setAttribute("aria-expanded", "false");
        }
      };

      submenu.addEventListener("toggle", onToggle);
      trigger.addEventListener("click", onTriggerClick);
      item.addEventListener("pointerenter", onPointerEnter);
      item.addEventListener("pointerleave", onPointerLeave);
      item.addEventListener("focusout", onFocusOut);
      submenu.addEventListener("click", onSubmenuClick);
      cleanups.push(() => {
        submenu.removeEventListener("toggle", onToggle);
        trigger.removeEventListener("click", onTriggerClick);
        item.removeEventListener("pointerenter", onPointerEnter);
        item.removeEventListener("pointerleave", onPointerLeave);
        item.removeEventListener("focusout", onFocusOut);
        submenu.removeEventListener("click", onSubmenuClick);
      });
    }

    const observer = new ResizeObserver(onResize);
    observer.observe(header);
    observer.observe(menu);
    sync();

    const button = header.querySelector<HTMLButtonElement>(".menu-button");
    const onMenuToggle = () => {
      if (popoverOk || header.classList.contains("is-wide")) return;
      const open = menu.classList.toggle("is-open");
      button?.setAttribute("aria-expanded", open ? "true" : "false");
    };
    button?.addEventListener("click", onMenuToggle);

    return () => {
      observer.disconnect();
      button?.removeEventListener("click", onMenuToggle);
      for (const cleanup of cleanups) cleanup();
    };
  }, []);

  return (
    <header className="site-header" ref={headerRef}>
      <div className="header-inner" ref={innerRef}>
        <a className="site-logo" href="/">
          Sugar Scratchie
        </a>
        <nav className="site-nav" aria-label="Primary">
          <button
            className="menu-button"
            type="button"
            popoverTarget="site-menu"
            popoverTargetAction="toggle"
            aria-controls="site-menu"
          >
            <Menu aria-hidden="true" size={16} strokeWidth={2.25} />
            <span>Menu</span>
          </button>
          <ul id="site-menu" className="site-menu" popover="auto" ref={menuRef}>
            {LINKS.map((link) => (
              <li key={link.href}>
                <a href={link.href} aria-current={active === link.href ? "page" : undefined}>
                  {link.label}
                </a>
              </li>
            ))}
            <NavDropdown id="gallery-menu" label="Gallery" links={GALLERY_LINKS} active={active} />
            <NavDropdown id="game-menu" label="Game" links={GAME_LINKS} active={active} />
          </ul>
        </nav>
        <button className="site-signout" type="button" onClick={signOut}>
          Sign out
        </button>
      </div>
    </header>
  );
}
