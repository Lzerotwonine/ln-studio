# Chuẩn Biên soạn Tài liệu Hướng dẫn Người dùng (LN-Studio)

Tài liệu này quy định 6 nguyên tắc bắt buộc khi viết hoặc cập nhật nội dung hướng dẫn trong `frontend/src/data/guides.ts`, `frontend/src/pages/GuidePage.tsx` và `frontend/src/components/HelpDrawer.tsx`.

---

## 1. Hướng tới người dùng cuối, loại bỏ ngôn ngữ kỹ thuật và báo cáo sửa lỗi

- Viết theo góc nhìn của người dịch và biên tập truyện; giải thích điều người dùng làm được và kết quả nhận được.
- **Không** đưa thuật ngữ lập trình, tên tệp nội bộ, mã khung giao tiếp hay thông số triển khai vào hướng dẫn (ví dụ: không viết `===TITLE===`, `master_prompt_vn.xml`, `0px lệch`, `cache`, `debounce`, `DOM`, `Portal`, `CodeMirror`).
- **Không** viết theo giọng báo cáo cập nhật hoặc tự khen sản phẩm (tránh các cụm như *“đã được cải tiến gọn sạch”*, *“hoàn toàn mượt mà”*, *“không còn giật lag”*, *“đối chiếu thẳng hàng cứng”*).

## 2. Tiêu đề ngắn gọn, bao quát (3–7 từ)

- Mỗi đề mục chỉ dài từ **3 đến 7 từ**, phản ánh đúng trọng tâm của phần nội dung bên dưới.
- Không nhồi nhiều vế, dấu ngoặc đơn giải thích dài hay ký hiệu liệt kê vào tiêu đề.
- Ví dụ chuẩn: *“Quản lý bộ truyện và tập”*, *“Tra và thêm thuật ngữ nhanh”*, *“Chọn mức Temperature phù hợp”*.

## 3. Tập trung vào tác dụng, không mô tả vị trí nút và chi tiết hiển nhiên

- Giải thích **tác dụng và thời điểm nên dùng** từng chức năng thay vì chỉ đường vị trí giao diện (*“bấm nút góc trên bên phải”*, *“nằm ở thanh bên trái phía trên nút Hướng dẫn”*).
- Bỏ qua các thao tác hiển nhiên ai cũng biết (như bấm nút đóng để tắt hộp thoại, gõ vào ô tìm kiếm để tìm).

## 4. Gọi tên chức năng rõ nghĩa, không để ký hiệu trần

- Luôn gọi chức năng bằng tên tiếng Việt dễ hiểu (ví dụ: *“Phân biệt chữ hoa và chữ thường”*, *“Khớp nguyên từ”*, *“Biểu thức chính quy”*, *“Giữ kiểu chữ hoa khi thay thế”*, *“Đổi kiểu chữ”*).
- Không viết các ký hiệu trần như `Aa`, `ab`, `.*`, `AB` mà thiếu tên gọi đầy đủ.

## 5. Gom toàn bộ phím tắt về đúng một bảng tra cứu

- Tất cả phím tắt (`Ctrl+F`, `Ctrl+H`, `Ctrl+Shift+F`, `Ctrl+D`, `Ctrl+B`, `Ctrl+I`, `Ctrl+S`, `Ctrl+Z`, `Ctrl+Y`, chọn nhiều dòng bằng `Shift + nhấp chuột`, `Esc`) được tập trung duy nhất tại bảng **Phím tắt** trong trang **Hướng dẫn** chung.
- Không lặp lại phím tắt rải rác trong mô tả từng màn hình hay quy trình tổng quan.

## 6. Nhất quán định dạng trích dẫn và thông số khuyến nghị

- Dùng dấu ngoặc kép cong `“...”` khi trích dẫn tên mục, chế độ, trạng thái hoặc ví dụ lời thoại; không dùng ngoặc kép thẳng `"..."` trong câu văn tiếng Việt.
- Thông số **Temperature** phải đồng bộ ở mọi nơi:
  - Mặc định: `0.30`.
  - `0.15–0.30`: ổn định, bám sát nguyên tác và giữ nhất quán thuật ngữ.
  - `0.35–0.50`: linh hoạt và giàu sắc thái cảm xúc hơn.
  - Không nên đặt vượt quá `0.70` để tránh diễn đạt xa nguyên tác.
