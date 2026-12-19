# Figma to Android

[English](README.md) | **Tiếng Việt**

Figma plugin + MCP bridge chạy local, cho AI agent (Claude Code, Codex, Cursor, Antigravity) đọc design trực tiếp từ Figma Desktop và chuyển thành UI Jetpack Compose. Không dùng Figma REST API hay Figma MCP server, nên **miễn phí** và **không dính rate limit**. Khi bạn cho phép, agent còn ghi được ngược vào Figma.

<!-- Video demo: kéo file .mp4 vào một issue hoặc PR trên GitHub, copy link user-attachments, dán vào đây. -->

```
Agent ──MCP──> bridge/mcp.mjs ──HTTP──> bridge/server.mjs ──WebSocket──> Figma plugin ──> figma.*
```

## Cấu trúc repo

- `code.ts`, `write.ts`, `ds.ts`, `ui.html`, `manifest.json` - Figma plugin "Design Live Bridge" (đọc, ghi, design system, cửa sổ plugin)
- `bridge/` - server local và MCP server (tự khởi động)
- `agent-plugin/` - skill `figma-to-compose` và rule cho agent
- `scripts/`, `templates/` - script cài đặt và file mẫu cho repo app

## Cách dùng

1. Cài đặt (macOS/Linux, Node.js >= 18):

```bash
git clone <url-repo-nay> ~/tools/figma-to-android
~/tools/figma-to-android/scripts/install.sh   # chọn agent trong menu
```

2. Trong Figma **Desktop**: **Plugins → Development → Import plugin from manifest...** → `manifest.json` trong thư mục clone.

3. Chạy **Design Live Bridge** và giữ cửa sổ plugin mở (chấm xanh = đã kết nối).

4. Nói với agent:

> Implement frame này bằng Compose: https://www.figma.com/design/...?node-id=12-34

Cài cho repo app (map token, component), cập nhật và các agent khác: xem [docs/SETUP.vi.md](docs/SETUP.vi.md).

### Hoặc để AI agent tự cài

Dán đoạn này vào Claude Code, Codex, Cursor hoặc Antigravity:

```
Install figma-to-android for me by following
https://github.com/Lazygarde/figma-plugin-bridge/blob/main/docs/AGENT_INSTALL.md
```

Agent sẽ clone repo, chạy script cài cho chính nó, chuẩn bị repo app nếu bạn muốn, và báo các bước phía Figma mà nó không tự làm được (import manifest, chạy plugin).

## Ví dụ

- **Figma → Compose**: agent đọc layout, token (kèm `codeSyntax`), variant và ảnh fill, viết màn hình, rồi so pixel với ảnh export từ Figma.
- **Ít token hơn**: `figma_get_node` với `format: "simplified"` nhỏ hơn khoảng 75% so với JSON gốc trên một màn hình thật.
- **Ghi ngược**: dựng frame từ một spec, tạo token và style, tạo component set có variant, thêm annotation handoff.

## Tool MCP

### Đọc (luôn bật)

- `figma_ping`, `figma_get_selection`, `figma_get_pages`, `figma_list_open_files` - kết nối, selection, page, file đang mở
- `figma_get_metadata` - cây layer gọn
- `figma_get_node` - thuộc tính đầy đủ, token đã resolve; `format: "simplified"` cho bản gọn
- `figma_get_component` - variant, property, overrides
- `figma_get_variables`, `figma_resolve_variables`, `figma_get_styles` - token và style
- `figma_get_annotations`, `figma_get_reactions` - ghi chú handoff và flow prototype
- `figma_export_image`, `figma_list_image_fills`, `figma_export_image_fills` - ảnh render và ảnh gốc
- `figma_compare_images`, `figma_compare_node` - so pixel

### Ghi (bị từ chối cho tới khi tick **Allow write** trong cửa sổ plugin)

- `figma_build_tree`, `figma_batch`, `figma_update`, `figma_delete`, `figma_clone`, `figma_reparent`, `figma_group`, `figma_ungroup` - dựng và sửa node
- `figma_create_page`, `figma_set_page`, `figma_select`, `figma_list_fonts`, `figma_load_fonts`, `figma_import_svg`, `figma_import_image` - page, font, asset
- `figma_upsert_paint_style`, `figma_upsert_text_style`, `figma_upsert_effect_style`, `figma_upsert_variable_collection`, `figma_upsert_variables`, `figma_bind_tokens` - token và style
- `figma_create_component`, `figma_combine_variants`, `figma_add_component_property`, `figma_create_instance`, `figma_set_instance_props`, `figma_copy_instance_overrides` - component
- `figma_set_annotations`, `figma_reference_overlay`, `figma_remove_overlay` - handoff và kiểm tra
- `figma_exec` - chạy code plugin tuỳ ý; cần thêm `FIGMA_EXEC=1` và **Allow exec**

Tool ghi có sẵn mặc định; đặt `FIGMA_WRITE=0` để ẩn. Chi tiết: [docs/SETUP.vi.md#tool-ghi](docs/SETUP.vi.md#tool-ghi).

## Phát triển

```bash
npm install && npm run build && npm run lint   # plugin -> code.js
cd bridge && node test-simplify.mjs            # test offline (smoke test: xem docs/SETUP.vi.md)
node bridge/live-write-test.mjs                # test tool ghi trên Figma thật (file nháp, bật Allow write)
```

Sửa source plugin xong thì relaunch plugin trong Figma.

## Lưu ý khi dùng

1. Gọi `figma_ping` trước. Mở nhiều file thì truyền `file` cho mọi tool.
2. Xem cây bằng `figma_get_metadata`, rồi lấy chi tiết từng phần; frame lớn thì dùng `format: "simplified"`.
3. Dùng token và style, không dùng giá trị cứng khi đã có token.
4. Cho agent ghi vào page riêng. Mỗi lệnh ghi là một bước undo; xoá và sửa cần id cụ thể.
5. Để **Allow exec** tắt trừ khi thật cần.

## Giới hạn

- Phải mở Figma Desktop và chạy plugin, và cần quyền edit file.
- Plugin là development plugin (chưa có trên Figma Community).
- Gói Starter chỉ cho 1 mode mỗi variable collection.
- Bridge chỉ nghe loopback; nó đọc được (và khi cho phép thì ghi được) file đang mở. Không expose ra mạng.
