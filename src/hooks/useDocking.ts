import React from "react";
import { BoxData, LayoutData, LayoutBase, PanelData, TabData } from "rc-dock";

/** Where a tab should land when it is opened into a layout that lacks it. */
export interface TabPlacement {
  /** A panel already holding one of these wins over `homePanelId`. */
  siblingTabIds?: string[];
  /** Panel id seeded in `initialLayout`. */
  homePanelId?: string;
  /** Skip candidate panels narrower than this many px (see SessionTabDef.minWidth). */
  minWidth?: number;
}

export interface DockingConfig {
  storagePrefix?: string;
  /** Filter unsupported persisted tabs and direct/history navigation in this host. */
  allowsTab?: (id: string) => boolean;
  initialLayout: LayoutData;
  /** Initial selected tabs, without changing which panels are open. */
  initialSelectedTabs?: readonly string[] | null;
  initialTabContents: { [key: string]: TabData };
  tabContentMap: Record<string, React.ReactElement>;
  tabContentFactory?: (tabId: string) => React.ReactElement | null;
  onTabsChanged?: (activeTabIds: string[]) => void;
  /** Resolve where a tab belongs. Omit to always append to the first panel. */
  placement?: (tabId: string) => TabPlacement | undefined;
  /** Fired when the user switches the active tab within a panel (the departing
   *  tab id). Not fired for switches driven by showTab(..., { recordHistory:
   *  false }) or for tab closes — hosts use this to record navigation history. */
  onTabSwitch?: (fromTabId: string) => void;
}

export interface DockingOperations {
  addTab: () => void;
  addTypedTab: (type: string, contentFactory: (tabId: string) => React.ReactElement) => string;
  resetLayout: () => void;
  toggleTab: (tabId: string) => void;
  showTab: (tabId: string, opts?: { recordHistory?: boolean }) => void;
  closeActiveTab: () => void;
  setFocusedPanelByElement: (element: HTMLElement) => void;
  /** Active tab of the panel containing `tabId` (null if the tab is gone). */
  activeTabOf: (tabId: string) => string | null;
  getSelectedTabs: () => string[];
  /** Restore selections without reopening tabs. Null uses the configured defaults. */
  restoreSelectedTabs: (selected: readonly string[] | null) => void;
  onLayoutChange: (
    newLayout: LayoutBase
  ) => void;
}

export interface DockingState {
  layout: LayoutData;
  tabContents: { [key: string]: TabData };
  loadTab: (tab: TabData) => TabData;
}

const getSerializableLayout = (l: LayoutBase): LayoutData => {
  function clean(box: any): any {
    const newBox: any = {};
    // Preserve panel/box id. rc-dock keys panels/boxes by id (DockBox.js),
    // and fixLayoutData() assigns a brand-new generated id to any box whose
    // id is missing. Dropping the id here makes every toggleTab/showTab/addTab
    // (which re-serialize the layout) produce fresh panel ids, which changes
    // the React keys and forces rc-dock to unmount + remount every cached tab —
    // wiping all in-component state (e.g. memory scanner results) on tab switch.
    if (box.id) newBox.id = box.id;
    if (box.mode) newBox.mode = box.mode;
    if (box.size) newBox.size = box.size;

    if (box.tabs) {
      newBox.tabs = box.tabs.map((t: any) => ({ id: t.id }));
      if (box.activeId) newBox.activeId = box.activeId;
    }

    if (box.children) {
      newBox.children = box.children.map(clean);
    }
    return newBox;
  }

  const serializableLayout: LayoutData = {
    dockbox: clean(l.dockbox),
  };

  if ((l as any).floatbox) {
    (serializableLayout as any).floatbox = clean((l as any).floatbox);
  }

  return serializableLayout;
};

// --- Layout tree helpers ---

/** Find the panel node (box holding `tabs`) that contains the given tab, or null. */
function findPanelContaining(dockbox: any, tabId: string): any | null {
  let result: any = null;
  const walk = (box: any) => {
    if (result || !box) return;
    if (box.tabs?.some((t: any) => t.id === tabId)) {
      result = box;
      return;
    }
    if (box.children) box.children.forEach(walk);
  };
  walk(dockbox);
  return result;
}

/** Find whether a tab exists in the layout and whether it's the active tab in its panel */
function findTabState(dockbox: any, tabId: string): { exists: boolean; isActive: boolean } {
  const panel = findPanelContaining(dockbox, tabId);
  return { exists: !!panel, isActive: panel?.activeId === tabId };
}

/** Set a tab as the active tab in its panel */
function activateTab(dockbox: any, tabId: string) {
  const walk = (box: any) => {
    if (!box) return;
    if (box.tabs?.some((t: { id: string }) => t.id === tabId)) {
      box.activeId = tabId;
    }
    if (box.children) box.children.forEach(walk);
  };
  walk(dockbox);
}

/** Collect every panel (box holding `tabs`) in tree order. */
function collectPanels(dockbox: any): any[] {
  const panels: any[] = [];
  const walk = (box: any) => {
    if (!box) return;
    if (box.tabs) panels.push(box);
    if (box.children) box.children.forEach(walk);
  };
  walk(dockbox);
  return panels;
}

/** Rendered width of a panel — rc-dock stamps every panel with
 *  `data-dockid` and getSerializableLayout() preserves the ids, so layout
 *  panel ids match the DOM. null when unmounted / id-less (treat as unknown). */
function measurePanelWidth(panel: any): number | null {
  if (!panel?.id || typeof document === "undefined") return null;
  const el = document.querySelector(`.dock-panel[data-dockid="${panel.id}"]`);
  return el ? el.getBoundingClientRect().width : null;
}

/**
 * Add a tab to the best available panel and activate it. Placement order:
 * a panel already holding a sibling (so a re-opened tab rejoins its family
 * wherever the user dragged it), then the tab's declared home panel, then the
 * first panel as a last resort. Callers that pass no placement get that last
 * resort — the historical behaviour.
 *
 * A tab with `minWidth` walks the same order but skips panels that are too
 * narrow for it (a PE viewer must not stack into the modules column); when
 * nothing is wide enough it takes the widest panel the user currently has.
 */
function addTabToBestPanel(dockbox: any, tabId: string, placement?: TabPlacement) {
  const { siblingTabIds, homePanelId, minWidth } = placement ?? {};
  const all = collectPanels(dockbox);
  const candidates = [
    siblingTabIds?.length ? all.find((p) => p.tabs.some((t: any) => siblingTabIds.includes(t.id))) : null,
    homePanelId ? all.find((p) => p.id === homePanelId) : null,
    ...all,
  ].filter((p, i, arr) => p && arr.indexOf(p) === i);

  let panel = candidates[0];
  if (minWidth !== undefined && candidates.length > 1) {
    const fits = candidates.find((p) => {
      const w = measurePanelWidth(p);
      return w === null || w >= minWidth;
    });
    if (fits) {
      panel = fits;
    } else {
      // Nothing is wide enough — settle for the widest.
      let best = -1;
      for (const p of candidates) {
        const w = measurePanelWidth(p) ?? -1;
        if (w > best) { best = w; panel = p; }
      }
    }
  }

  if (panel?.tabs) {
    panel.tabs.push({ id: tabId });
    panel.activeId = tabId;
  } else {
    if (!dockbox.children) dockbox.children = [];
    dockbox.children.push({ tabs: [{ id: tabId }], activeId: tabId });
  }
}

/** Collect the set of active tab ids across all panels (one per panel). Id-independent, so it
 *  works even before rc-dock assigns panel ids. A tab switch within a panel shows up as the old
 *  active leaving this set and the new active entering it. */
function collectActiveTabIds(box: any, set: Set<string> = new Set()): Set<string> {
  if (!box) return set;
  if (box.tabs && box.tabs.length > 0) {
    const active = box.activeId ?? box.tabs[0].id;
    if (active) set.add(active);
  }
  if (box.children) box.children.forEach((c: any) => collectActiveTabIds(c, set));
  return set;
}

/** Return the active tab id of the panel that contains the given tab (null if not found). */
function activeTabOfPanelWith(box: any, tabId: string): string | null {
  const panel = findPanelContaining(box, tabId);
  return panel ? (panel.activeId ?? panel.tabs[0].id) : null;
}

function selectedTabs(layout: LayoutData): string[] {
  const selected = new Set<string>();
  for (const box of [layout.dockbox, layout.floatbox, layout.windowbox, layout.maxbox]) {
    collectActiveTabIds(box, selected);
  }
  return [...selected];
}

function selectSurvivingTabs(box: BoxData, selected: readonly string[]): BoxData {
  let changed = false;
  const children = box.children.map((child): BoxData | PanelData => {
    let next = child;
    if ("children" in child) {
      next = selectSurvivingTabs(child, selected);
    } else {
      const activeId = selected.find((id) => child.tabs.some((tab) => tab.id === id));
      if (activeId && activeId !== child.activeId) next = { ...child, activeId };
    }
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...box, children } : box;
}

function layoutWithSelection(layout: LayoutData, selected: readonly string[]): LayoutData {
  const dockbox = selectSurvivingTabs(layout.dockbox, selected);
  const floatbox = layout.floatbox && selectSurvivingTabs(layout.floatbox, selected);
  const windowbox = layout.windowbox && selectSurvivingTabs(layout.windowbox, selected);
  const maxbox = layout.maxbox && selectSurvivingTabs(layout.maxbox, selected);
  if (dockbox === layout.dockbox && floatbox === layout.floatbox &&
      windowbox === layout.windowbox && maxbox === layout.maxbox) return layout;
  return { ...layout, dockbox, floatbox, windowbox, maxbox };
}

/** Collect all tab IDs present in a layout box tree */
function collectTabIds(box: any): string[] {
  const ids = new Set<string>();
  const walk = (b: any) => {
    if (b?.tabs) b.tabs.forEach((t: any) => { if (t.id) ids.add(t.id); });
    if (b?.children) b.children.forEach(walk);
  };
  walk(box);
  return Array.from(ids);
}

function filterSavedLayout(layout: LayoutData, allowed: (id: string) => boolean) {
  function visit(box: BoxData) {
    for (const child of box.children) {
      if ("children" in child) visit(child);
      else {
        child.tabs = child.tabs.filter(tab => !!tab.id && allowed(tab.id));
        if (!child.tabs.some(tab => tab.id === child.activeId)) child.activeId = child.tabs[0]?.id;
      }
    }
  }
  for (const box of [layout.dockbox, layout.floatbox, layout.maxbox, layout.windowbox]) {
    if (box) visit(box);
  }
}

export function useDocking(config: DockingConfig): DockingState & DockingOperations {
  const {
    storagePrefix = "rc-dock",
    initialLayout,
    initialTabContents,
    tabContentMap,
    tabContentFactory,
    onTabsChanged,
    placement,
    allowsTab,
  } = config;

  const LAYOUT_STORAGE_KEY = `${storagePrefix}.layout`;
  const TABS_STORAGE_KEY = `${storagePrefix}.tabs`;
  const TAB_ID_COUNTER_STORAGE_KEY = `${storagePrefix}.tab_id_counter`;

  const [layout, setLayout] = React.useState<LayoutData>(() => {
    let layout = initialLayout;
    try {
      const savedLayout = localStorage.getItem(LAYOUT_STORAGE_KEY);
      if (savedLayout) {
        const saved: LayoutData = JSON.parse(savedLayout);
        if (allowsTab) filterSavedLayout(saved, allowsTab);
        layout = saved;
      }
    } catch { /* use the configured layout */ }
    if (config.initialSelectedTabs === undefined) return layout;
    return layoutWithSelection(layout, config.initialSelectedTabs ?? selectedTabs(initialLayout));
  });

  const [tabContents, setTabContents] = React.useState<{
    [key: string]: TabData;
  }>(() => {
    try {
      const savedTabs = localStorage.getItem(TABS_STORAGE_KEY);
      if (!savedTabs) return initialTabContents;
      const saved = JSON.parse(savedTabs);
      if (allowsTab) {
        for (const id of Object.keys(saved)) {
          if (!allowsTab(id)) delete saved[id];
          else if (initialTabContents[id]) saved[id] = initialTabContents[id];
        }
      }
      return saved;
    } catch {
      return initialTabContents;
    }
  });

  const tabIdCounterRef = React.useRef<number>(
    (() => {
      const savedCounter = localStorage.getItem(TAB_ID_COUNTER_STORAGE_KEY);
      return savedCounter ? parseInt(savedCounter, 10) : Object.keys(initialTabContents).length;
    })()
  );

  // Tab-activation detection for navigation history. The set of active tabs (one per panel) is
  // diffed on every layout change: a switch within a panel shows up as one tab leaving the set
  // and one entering it — the departing tab is reported through onTabSwitch. navTargetRef marks
  // a switch caused by history restoration (showTab with recordHistory: false) so the diff
  // doesn't re-record it.
  const activeTabSetRef = React.useRef<Set<string>>(collectActiveTabIds(layout.dockbox));
  const navTargetRef = React.useRef<string | true | null>(null);
  const layoutRef = React.useRef(layout);
  layoutRef.current = layout;
  const onTabSwitchRef = React.useRef(config.onTabSwitch);
  onTabSwitchRef.current = config.onTabSwitch;

  React.useEffect(() => {
    const serializableTabs: { [key: string]: Partial<TabData> } = {};
    for (const id in tabContents) {
      const { id: tabId, title, closable } = tabContents[id];
      serializableTabs[id] = { id: tabId, title, closable };
    }
    localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify(serializableTabs));
  }, [tabContents, TABS_STORAGE_KEY]);

  const loadTab = React.useCallback(
    (tab: TabData): TabData => {
      let finalTab: TabData;

      if (tab.id && tab.id in tabContents) {
        const loadedTab = { ...tabContents[tab.id] };
        if (!loadedTab.content) {
          if (loadedTab.id && loadedTab.id in tabContentMap) {
            loadedTab.content = tabContentMap[loadedTab.id];
          } else if (tabContentFactory && loadedTab.id) {
            // Try factory for dynamic tabs (e.g., memory-1, memory-2)
            const factoryContent = tabContentFactory(loadedTab.id);
            if (factoryContent) {
              loadedTab.content = factoryContent;
            } else {
              loadedTab.content = React.createElement("div", null, `Content for ${loadedTab.title}`);
            }
          } else {
            loadedTab.content = React.createElement("div", null, `Content for ${loadedTab.title}`);
          }
        }
        finalTab = loadedTab;
      } else if (tab.id && tab.id in initialTabContents) {
        finalTab = { ...initialTabContents[tab.id] };
      } else {
        finalTab = tab;
      }

      // Always respect the closable property from initial configuration
      if (tab.id && tab.id in initialTabContents) {
        finalTab.closable = initialTabContents[tab.id].closable;
      }

      finalTab.cached = true;
      return finalTab;
    },
    [tabContents, tabContentMap, tabContentFactory, initialTabContents]
  );

  const addTab = React.useCallback(() => {
    tabIdCounterRef.current++;
    localStorage.setItem(
      TAB_ID_COUNTER_STORAGE_KEY,
      tabIdCounterRef.current.toString()
    );
    const newId = `tab${tabIdCounterRef.current}`;

    setTabContents((currentTabs) => ({
      ...currentTabs,
      [newId]: {
        id: newId,
        title: `Tab ${tabIdCounterRef.current}`,
        content: React.createElement("div", null, `Hello World ${tabIdCounterRef.current}`),
        closable: true,
      },
    }));

    setLayout((currentLayout) => {
      // Use getSerializableLayout to avoid circular references from React elements
      const newLayout = JSON.parse(JSON.stringify(getSerializableLayout(currentLayout)));

      let panel: any;
      const findPanel = (box: any) => {
        if (panel) return;
        if (box.tabs) {
          panel = box;
        } else if (box.children) {
          for (const child of box.children) {
            findPanel(child);
          }
        }
      };

      findPanel(newLayout.dockbox);

      if (panel && panel.tabs) {
        panel.tabs.push({ id: newId });
      } else {
        if (!newLayout.dockbox.children) {
          newLayout.dockbox.children = [];
        }
        newLayout.dockbox.children.push({ tabs: [{ id: newId }] });
      }

      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(newLayout));

      return newLayout;
    });
  }, [LAYOUT_STORAGE_KEY, TAB_ID_COUNTER_STORAGE_KEY]);

  const addTypedTab = React.useCallback((type: string, contentFactory: (tabId: string) => React.ReactElement): string => {
    // Find existing tab IDs of this type to determine the lowest available number
    const existingIds = new Set<number>();
    const findExistingTypeIds = (box: any) => {
      if (box.tabs) {
        box.tabs.forEach((tab: any) => {
          if (tab.id === type) {
            existingIds.add(0); // The base ID "memory" corresponds to number 0 (display as 1)
          } else if (tab.id?.startsWith(`${type}-`)) {
            const num = parseInt(tab.id.slice(type.length + 1), 10);
            if (!isNaN(num)) {
              existingIds.add(num);
            }
          }
        });
      }
      if (box.children) {
        box.children.forEach(findExistingTypeIds);
      }
    };
    findExistingTypeIds(layout.dockbox);

    // Find the lowest available number (0-based internally, 1-based for display)
    let nextNumber = 0;
    while (existingIds.has(nextNumber)) {
      nextNumber++;
    }

    // Generate ID: first one is just the type, subsequent ones get numbers
    const newId = nextNumber === 0 ? type : `${type}-${nextNumber}`;
    const displayNumber = nextNumber + 1;

    // Capitalize first letter for title
    const typeTitle = type.charAt(0).toUpperCase() + type.slice(1);
    const title = displayNumber === 1 ? typeTitle : `${typeTitle} ${displayNumber}`;

    setTabContents((currentTabs) => ({
      ...currentTabs,
      [newId]: {
        id: newId,
        title,
        content: contentFactory(newId),
        closable: true,
      },
    }));

    setLayout((currentLayout) => {
      // Use getSerializableLayout to avoid circular references from React elements
      const newLayout = JSON.parse(JSON.stringify(getSerializableLayout(currentLayout)));

      // Land next to a tab of the same type; failing that, the type's home panel.
      const siblingTabIds = Array.from(existingIds).map((n) => (n === 0 ? type : `${type}-${n}`));
      addTabToBestPanel(newLayout.dockbox, newId, {
        siblingTabIds,
        homePanelId: placement?.(type)?.homePanelId,
        minWidth: placement?.(type)?.minWidth,
      });

      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(newLayout));

      return newLayout;
    });

    return newId;
  }, [layout, LAYOUT_STORAGE_KEY, placement]);

  const resetLayout = React.useCallback(() => {
    setLayout(initialLayout);
    setTabContents(initialTabContents);
    const initialCounter = Object.keys(initialTabContents).length;
    tabIdCounterRef.current = initialCounter;
    localStorage.setItem(TAB_ID_COUNTER_STORAGE_KEY, initialCounter.toString());
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(initialLayout));

    if (onTabsChanged) {
      onTabsChanged(collectTabIds(initialLayout.dockbox));
    }
  }, [initialLayout, initialTabContents, LAYOUT_STORAGE_KEY, TAB_ID_COUNTER_STORAGE_KEY, onTabsChanged]);

  const toggleTab = React.useCallback((tabId: string) => {
    if (allowsTab && !allowsTab(tabId)) return;
    setLayout((currentLayout) => {
      const { exists, isActive } = findTabState(currentLayout.dockbox, tabId);

      const newLayout = JSON.parse(
        JSON.stringify(getSerializableLayout(currentLayout))
      );

      if (exists && isActive) {
        // Tab exists and is active - close it
        const removeTab = (box: any) => {
          if (!box) return;
          if (box.tabs) {
            const tabIndex = box.tabs.findIndex((t: { id: string }) => t.id === tabId);
            if (tabIndex !== -1) {
              box.tabs.splice(tabIndex, 1);

              // If this was the active tab, set a new active tab or clear activeId
              if (box.activeId === tabId) {
                if (box.tabs.length > 0) {
                  // Set the first remaining tab as active
                  box.activeId = box.tabs[0].id;
                } else {
                  // No tabs left, clear activeId
                  delete box.activeId;
                }
              }
            }
          }
          if (box.children) {
            box.children.forEach(removeTab);
          }
        };
        removeTab(newLayout.dockbox);
      } else if (exists) {
        activateTab(newLayout.dockbox, tabId);
      } else {
        addTabToBestPanel(newLayout.dockbox, tabId, placement?.(tabId));
      }

      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(newLayout));

      if (onTabsChanged) {
        onTabsChanged(collectTabIds(newLayout.dockbox));
      }

      return newLayout;
    });
  }, [LAYOUT_STORAGE_KEY, onTabsChanged, placement, allowsTab]);

  const showTab = React.useCallback((tabId: string, opts?: { recordHistory?: boolean }) => {
    if (allowsTab && !allowsTab(tabId)) return;
    setLayout((currentLayout) => {
      const { exists, isActive } = findTabState(currentLayout.dockbox, tabId);

      // If tab already exists and is active, no layout change needed
      if (exists && isActive) {
        return currentLayout;
      }

      // History restoration: mark the activation so the tab-switch diff effect
      // doesn't re-record it. Only set when a change actually happens — a stale
      // marker would swallow the next organic switch to this tab.
      if (opts?.recordHistory === false) {
        navTargetRef.current = tabId;
      }

      const newLayout = JSON.parse(
        JSON.stringify(getSerializableLayout(currentLayout))
      );

      if (exists) {
        activateTab(newLayout.dockbox, tabId);
      } else {
        addTabToBestPanel(newLayout.dockbox, tabId, placement?.(tabId));
      }

      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(newLayout));

      if (onTabsChanged) {
        onTabsChanged(collectTabIds(newLayout.dockbox));
      }

      return newLayout;
    });
  }, [LAYOUT_STORAGE_KEY, onTabsChanged, placement, allowsTab]);

  const getSelectedTabs = React.useCallback(() => selectedTabs(layoutRef.current), []);

  const restoreSelectedTabs = React.useCallback((selection: readonly string[] | null) => {
    const selected = selection ?? selectedTabs(initialLayout);
    setLayout((current) => {
      const next = layoutWithSelection(current, selected);
      if (next !== current) navTargetRef.current = true;
      return next;
    });
  }, [initialLayout]);

  const onLayoutChange = React.useCallback(
    (
      newLayout: LayoutBase
    ) => {
      const serializableLayout = getSerializableLayout(newLayout);
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(serializableLayout));

      const newLayoutData = newLayout as LayoutData;

      const dockTabIds = newLayoutData.dockbox ? collectTabIds(newLayoutData.dockbox) : [];
      // Also search floatbox for undocked/floating tabs
      const floatbox = (newLayoutData as any).floatbox;
      const floatTabIds = floatbox ? collectTabIds(floatbox) : [];
      const allTabIds = [...new Set([...dockTabIds, ...floatTabIds])];

      setLayout(newLayoutData);

      const activeTabIdSet = new Set(allTabIds);
      setTabContents((currentTabs) => {
        const currentKeys = Object.keys(currentTabs);
        // If the same tabs exist, return the same reference to avoid unnecessary re-renders
        if (currentKeys.length === activeTabIdSet.size && currentKeys.every(k => activeTabIdSet.has(k))) {
          return currentTabs;
        }
        const newTabs: { [key: string]: TabData } = {};
        for (const tabId of activeTabIdSet) {
          if (currentTabs[tabId]) {
            newTabs[tabId] = currentTabs[tabId];
          }
        }
        return newTabs;
      });

      if (onTabsChanged) {
        onTabsChanged(allTabIds);
      }
    },
    [LAYOUT_STORAGE_KEY, onTabsChanged]
  );

  /** Identify the focused tab by walking from a DOM element up to its dock-panel,
   *  then reading the active tabpane's id attribute (which rc-dock sets to the tab ID). */
  const focusedTabIdRef = React.useRef<string | null>(null);

  const setFocusedPanelByElement = React.useCallback((element: HTMLElement) => {
    const panel = element.closest('.dock-panel') as HTMLElement | null;
    if (!panel) return;
    const activePane = panel.querySelector('.dock-tabpane-active[id]') as HTMLElement | null;
    if (activePane?.id) {
      focusedTabIdRef.current = activePane.id;
    }
  }, []);

  const closeActiveTab = React.useCallback(() => {
    const tabId = focusedTabIdRef.current;
    if (!tabId) return;

    setLayout((currentLayout) => {
      const { exists } = findTabState(currentLayout.dockbox, tabId);
      if (!exists) return currentLayout;

      const newLayout = JSON.parse(JSON.stringify(getSerializableLayout(currentLayout)));
      const removeTab = (box: any) => {
        if (!box) return;
        if (box.tabs) {
          const idx = box.tabs.findIndex((t: any) => t.id === tabId);
          if (idx !== -1) {
            box.tabs.splice(idx, 1);
            if (box.activeId === tabId) {
              if (box.tabs.length > 0) {
                const newIdx = Math.min(idx, box.tabs.length - 1);
                box.activeId = box.tabs[newIdx].id;
                focusedTabIdRef.current = box.activeId;
              } else {
                delete box.activeId;
                focusedTabIdRef.current = null;
              }
            }
          }
        }
        if (box.children) box.children.forEach(removeTab);
      };
      removeTab(newLayout.dockbox);

      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(newLayout));
      if (onTabsChanged) {
        onTabsChanged(collectTabIds(newLayout.dockbox));
      }
      return newLayout;
    });
  }, [LAYOUT_STORAGE_KEY, onTabsChanged]);

  // Detect tab switches by diffing the active-tab set on every layout change. A switch within a
  // panel appears as exactly one tab leaving the set and one entering; the departing tab is
  // reported to onTabSwitch — unless the switch was driven by history restoration (navTargetRef)
  // or the departing tab was closed (not switched away from).
  React.useEffect(() => {
    const newSet = collectActiveTabIds(layout.dockbox);
    const prevSet = activeTabSetRef.current;
    const lost = [...prevSet].filter(id => !newSet.has(id));
    const gained = [...newSet].filter(id => !prevSet.has(id));
    activeTabSetRef.current = newSet;

    // The marker only applies to the layout change our own showTab produced —
    // whatever this change is, it must not leak into a later one.
    const restoreTarget = navTargetRef.current;
    navTargetRef.current = null;

    // Only a clean 1↔1 swap is an unambiguous single-panel tab switch.
    if (lost.length !== 1 || gained.length !== 1) return;
    const switchedFrom = lost[0];
    const switchedTo = gained[0];

    // A switch we initiated via history restoration — don't record.
    if (restoreTarget === true || restoreTarget === switchedTo) return;
    // If the departing tab no longer exists anywhere, it was closed (not switched away from) —
    // don't record it, otherwise "back" would reopen a just-closed tab.
    if (!findPanelContaining(layout.dockbox, switchedFrom)) return;

    onTabSwitchRef.current?.(switchedFrom);
  }, [layout]);

  const activeTabOf = React.useCallback(
    (tabId: string): string | null => activeTabOfPanelWith(layout.dockbox, tabId),
    [layout]
  );

  return {
    layout,
    tabContents,
    loadTab,
    addTab,
    addTypedTab,
    resetLayout,
    toggleTab,
    showTab,
    onLayoutChange,
    setFocusedPanelByElement,
    closeActiveTab,
    activeTabOf,
    getSelectedTabs,
    restoreSelectedTabs,
  };
}
