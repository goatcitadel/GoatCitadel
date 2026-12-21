# Archived PixelOffice UI

The dormant shared PixelOffice simulation was retired from active source during the Five Focused Improvements work. No application mounted it on the implementation base revision, `30958cdbcfe2a8dc3234929fbee6bdf4b2248b15`.

Retired paths:

- `packages/mission-control-shared/src/components/PixelOfficeCanvas.tsx` and its component tests.
- `packages/mission-control-shared/src/pixel-office/`, including its simulation-only assets and tests.
- `apps/mission-control-next/public/assets/pixel-office/` held the layout, character, furniture, floor, wall, and scene assets. The separate 3D Office assets remained in the tree at that time.
- PixelOffice-only sections of the mixed branch-tail test and the obsolete TypeScript exclusion.

Git history at the base revision retains the implementation and assets. The corresponding license records remain as retired provenance in `ASSET_LICENSES.md`. There is no duplicate archive directory. Add-on identifiers, runtime APIs, persisted settings, unrelated assets, and generic add-on tests remain unchanged; this retirement is not an add-on uninstall or a data migration.

## 3D Office

The 3D Office was retired separately. At revision `503a4075023d55ead92832d6220f182f18a54c80`, Mission Control no longer mounted the WebGL scene. Old Office and Herd Lab links still open Ops Kanban.

That revision preserves the following files in Git history.

- `packages/mission-control-shared/src/components/OfficeCanvas.tsx` and `OfficeCanvasErrorBoundary.tsx`
- `packages/mission-control-shared/src/data/office-zones.ts` and the tests for the scene and zones
- `apps/mission-control-next/public/assets/office/`, including `asset-manifest.json`, the operator and goat models, environment and furniture kits, and textures

The [source manifest](./office-source-manifest.json) records the original `apps/mission-control/public/assets/office/` paths, hashes and source bundle locations. [Asset licenses](../ASSET_LICENSES.md) and [credits](../CREDITS.md) retain the attributions for earlier distributions.
