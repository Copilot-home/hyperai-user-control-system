# Điều phối nhiều AI trên cùng một repo

Tài liệu này mô tả cơ chế để Claude, Codex, GPT, Copilot và con người cùng làm việc trên một repo mà không giẫm lên nhau, và mỗi thay đổi đều được một bên khác thẩm định trước khi coi là xong.

Phạm vi: cơ chế **điều phối và thẩm định**, không phải runtime tự động. Không có agent nào được "tự chạy" qua cơ chế này. Mỗi agent vẫn cần được người mở và đưa việc.

## Thành phần

| File | Vai trò |
|---|---|
| `coordination/ledger.jsonl` | Sổ cái chung, chỉ thêm dòng (append-only). Là nguồn sự thật duy nhất. |
| `scripts/coord/coord-core.mjs` | Logic trạng thái thuần: kiểm tra lệnh, áp dụng sự kiện, khóa theo đường dẫn. Không có I/O. |
| `scripts/coord/coord.mjs` | CLI đọc/ghi sổ cái, có khóa file để hai tiến trình không ghi đè nhau. Không phụ thuộc thư viện ngoài. |
| `scripts/coord/coord.test.mjs` | Test cho lõi logic và cho CLI chạy song song. |
| `AGENTS.md` | Hướng dẫn cho Codex và các công cụ đọc chuẩn `AGENTS.md`. |
| `CLAUDE.md` | Claude Code đọc file này; nó nhập `AGENTS.md`. |
| `.github/copilot-instructions.md` | Hướng dẫn cho GitHub Copilot. |
| `.gitattributes` | `ledger.jsonl` dùng `merge=union`, để hai nhánh cùng thêm dòng thì git không báo xung đột. |

Chạy test: `npm run test:coord`.

## Khái niệm

- **Task**: một việc có tiêu đề và danh sách **đường dẫn** được phép chạm tới (`backend/api`, `docs/x.md`, hoặc `.` cho cả repo).
- **Claim**: một agent nhận task. Claim có **lease** (mặc định 120 phút, tối đa 24 giờ). Hết lease mà không làm tiếp thì task tự mở lại, agent khác nhận được. Điều này tránh việc một agent treo làm kẹt cả repo.
- **Khóa theo đường dẫn**: khi claim, hệ thống từ chối nếu đường dẫn của task chồng lên đường dẫn của task đang được giữ. Chồng lên nghĩa là bằng nhau hoặc một bên nằm trong thư mục của bên kia. `backend/service` và `backend/services` không chồng nhau.
- **Handoff**: giao claim đang còn hiệu lực cho agent khác, kèm tóm tắt trạng thái.
- **Complete**: đánh dấu xong và bắt buộc có **bằng chứng** (`--evidence`, ví dụ `npm run test:coord -> 15 pass`). Task chuyển sang `review`, và các đường dẫn vẫn bị giữ.
- **Review**: một agent khác hoặc con người duyệt. Người đã complete không được review việc của mình (`SELF_REVIEW`). `approve` đóng task. `changes` đưa task về `changes_requested` để ai đó nhận lại.

## Vòng đời

```
            post
              │
              ▼
   ┌────────► open ◄──────────── release
   │           │  claim                 ▲
   │           ▼                        │
   │        claimed ──handoff──► claimed (người khác)
   │         │   │   (lease hết hạn ⇒ claimable lại)
   │   block │   │ complete --evidence
   │         ▼   ▼
   │      blocked   review ──approve──► done
   │         │        │
   │         │        └──changes──► changes_requested ──claim──┐
   └─────────┴─────────────────────────────────────────────────┘
```

Quy tắc chung:

- Chỉ người đang giữ claim còn hiệu lực mới được `handoff`, `release`, `block`, `complete`.
- Task `done` không đổi nữa. Muốn làm tiếp thì post task mới.
- Mọi lệnh bị từ chối đều thoát với mã 2 và in mã lỗi (`PATH_CONFLICT`, `CLAIMED_BY_OTHER`, `NOT_OWNER`, `SELF_REVIEW`, …). Mã lỗi nằm trong `coord-core.mjs`.

## Lệnh

```bash
# Xem bảng
node scripts/coord/coord.mjs status          # hoặc: status --json
node scripts/coord/coord.mjs next --agent codex    # việc codex được nhận ngay bây giờ

# Tạo việc
node scripts/coord/coord.mjs post --title "Sửa parser lease" --paths backend/agent-runtime

# Làm việc (đặt COORD_AGENT để khỏi gõ --agent)
export COORD_AGENT=codex
node scripts/coord/coord.mjs claim T-xxxx
node scripts/coord/coord.mjs handoff T-xxxx --to claude --summary "đã xong phần A, còn test B"
node scripts/coord/coord.mjs block T-xxxx --reason "chờ API key"
node scripts/coord/coord.mjs complete T-xxxx --evidence "npm run test:agent-runtime -> 12 pass"

# Thẩm định (agent khác hoặc người)
COORD_AGENT=claude node scripts/coord/coord.mjs review T-xxxx --verdict approve
COORD_AGENT=claude node scripts/coord/coord.mjs review T-xxxx --verdict changes --note "thiếu test cho lease hết hạn"

# Lịch sử
node scripts/coord/coord.mjs log T-xxxx
```

Biến môi trường:

- `COORD_AGENT`: tên agent mặc định. Tên chỉ gồm chữ thường, số và dấu gạch ngang, dài 2–32 ký tự.
- `COORD_DIR`: thư mục chứa sổ cái. Mặc định là `coordination/` trong repo.

## Dùng trên máy có nhiều công cụ

Các công cụ cài trên cùng một máy có thể dùng chung một sổ cái mà không cần git:

```bash
export COORD_DIR="$HOME/.hyperai-coord"   # mọi công cụ trên máy trỏ về đây
```

Khi đó sổ cái nằm ngoài repo và không được commit. Khi cần chia sẻ giữa các máy thì dùng repo (mặc định), rồi commit và push `ledger.jsonl`.

Lưu ý khi đồng bộ qua git: hai máy cùng thêm việc rồi push sẽ cho sổ cái có các dòng xen kẽ. `merge=union` giữ cả hai bên, và thứ tự theo `ts` là đủ để đọc. Nếu một máy đã claim cùng một task mà máy kia cũng claim, `status` sau khi merge sẽ hiện theo dòng nào đến sau trong file. Vì vậy hãy tránh claim cùng task trên hai máy chưa đồng bộ.

## Cách từng hệ thống được đưa vào

- **Codex** đọc `AGENTS.md` tự động khi bắt đầu trong repo.
- **Claude Code** đọc `CLAUDE.md`, file này nhập `AGENTS.md` bằng `@AGENTS.md`.
- **GitHub Copilot** đọc `.github/copilot-instructions.md` (Copilot coding agent cũng đọc `AGENTS.md`).
- **GPT** (ChatGPT hoặc một ứng dụng gọi API) chỉ điều phối được nếu nó chạy trong môi trường có shell và truy cập repo. Nếu không, người dùng copy đầu ra của `status` và `next` vào cuộc trò chuyện, rồi copy lệnh GPT đề xuất về để chạy.

## Giới hạn đã biết

- Khóa là **khóa file cục bộ**. Nó bảo vệ các tiến trình trên cùng một máy hoặc cùng một thư mục chia sẻ. Nó không bảo vệ được khi hai máy ghi cùng một sổ cái qua mạng mà không qua git.
- Khóa cũ hơn 30 giây bị coi là treo và được xóa. Điều này hiếm, nhưng về lý thuyết có thể gây ghi chồng nếu một tiến trình bị treo đúng lúc.
- Lease hết hạn chỉ mở lại task. Hệ thống không tự báo cho agent đang giữ task. Agent có thể mất claim giữa chừng và chỉ phát hiện khi gọi lệnh tiếp theo (`NOT_OWNER`).
- Cơ chế không kiểm tra agent có thật sự chỉnh đúng đường dẫn đã khai báo hay không. Người thẩm định cần xem `git diff` so với `paths` của task.
- Chưa có thử nghiệm thực tế với Codex, GPT hay Copilot trên máy của người dùng. Chỉ có test tự động cho CLI và lõi logic. Muốn chắc chắn từng công cụ thật sự làm theo `AGENTS.md`, cần chạy một kịch bản thật với từng công cụ.

## Cách thẩm định (cho người review)

1. `npm run test:coord` phải xanh (15 test).
2. Đọc `scripts/coord/coord-core.mjs`: bảng quy tắc nằm trong các hàm `decide*`. Đặc biệt kiểm tra `requireOwner`, `decideReview` (SELF_REVIEW) và kiểm tra xung đột đường dẫn trong `decideClaim`.
3. Chạy thử trên thư mục tạm để không đụng sổ cái thật:
   ```bash
   export COORD_DIR=$(mktemp -d)
   node scripts/coord/coord.mjs post --title demo --paths docs --agent human
   COORD_AGENT=claude node scripts/coord/coord.mjs claim <ID>
   COORD_AGENT=codex  node scripts/coord/coord.mjs claim <ID>   # phải bị CLAIMED_BY_OTHER
   ```
4. Kiểm tra `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md` có cùng một quy tắc hay không.
