"""Zero-dependency pure-Python QR Code (Byte mode, ECC Level L, Versions 1-6) SVG generator."""

from __future__ import annotations

# Standard QR Code Version 1-6 specs for Error Correction Level L (single block for V1-V5, 2 blocks for V6)
# Format: version -> (size, total_data_codewords, ec_codewords_per_block, num_blocks, alignment_centers)
_VERSION_SPECS: dict[int, tuple[int, int, int, int, tuple[int, ...]]] = {
    1: (21, 19, 7, 1, ()),
    2: (25, 34, 10, 1, (6, 18)),
    3: (29, 55, 15, 1, (6, 22)),
    4: (33, 80, 20, 1, (6, 26)),
    5: (37, 108, 26, 1, (6, 30)),
    6: (41, 136, 18, 2, (6, 34)),
}

# GF(256) with primitive polynomial 0x11D (x^8 + x^4 + x^3 + x^2 + 1)
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator_poly(degree: int) -> list[int]:
    poly = [1]
    for i in range(degree):
        root = _GF_EXP[i]
        nxt = [0] * (len(poly) + 1)
        for j, coef in enumerate(poly):
            nxt[j] ^= coef
            nxt[j + 1] ^= _gf_mul(coef, root)
        poly = nxt
    return poly


def _rs_encode(data: list[int], ec_len: int) -> list[int]:
    gen = _rs_generator_poly(ec_len)
    buf = list(data) + [0] * ec_len
    for i in range(len(data)):
        coef = buf[i]
        if coef != 0:
            for j in range(1, len(gen)):
                buf[i + j] ^= _gf_mul(gen[j], coef)
    return buf[len(data) :]


def _select_version(byte_len: int) -> int:
    # Byte mode overhead: 4 bits mode + 8 bits length (V1-V9) + up to 4 bits terminator = 12 bits (+4 term)
    needed_bits = 4 + 8 + byte_len * 8
    for ver in range(1, 7):
        _, data_cw, _, _, _ = _VERSION_SPECS[ver]
        if needed_bits <= data_cw * 8:
            return ver
    raise ValueError("Nội dung URL quá dài cho mã QR (tối đa ~134 bytes).")


def _encode_data_codewords(payload: bytes, data_cw: int) -> list[int]:
    bits: list[int] = []

    def _append_bits(val: int, count: int) -> None:
        for shift in range(count - 1, -1, -1):
            bits.append((val >> shift) & 1)

    _append_bits(0b0100, 4)  # Byte mode
    _append_bits(len(payload), 8)  # Character count (V1-V9)
    for b in payload:
        _append_bits(b, 8)

    cap_bits = data_cw * 8
    term_len = min(4, cap_bits - len(bits))
    _append_bits(0, term_len)
    while len(bits) % 8 != 0:
        bits.append(0)

    out: list[int] = []
    for i in range(0, len(bits), 8):
        byte_val = 0
        for j in range(8):
            byte_val = (byte_val << 1) | bits[i + j]
        out.append(byte_val)

    pad_bytes = (0xEC, 0x11)
    pad_idx = 0
    while len(out) < data_cw:
        out.append(pad_bytes[pad_idx % 2])
        pad_idx += 1
    return out


def _interleave_codewords(data: list[int], ec_len: int, num_blocks: int) -> list[int]:
    if num_blocks == 1:
        return data + _rs_encode(data, ec_len)
    block_size = len(data) // num_blocks
    data_blocks = [data[i * block_size : (i + 1) * block_size] for i in range(num_blocks)]
    ec_blocks = [_rs_encode(blk, ec_len) for blk in data_blocks]
    out: list[int] = []
    for i in range(block_size):
        for blk in data_blocks:
            out.append(blk[i])
    for i in range(ec_len):
        for blk in ec_blocks:
            out.append(blk[i])
    return out


def _format_bits_l(mask_id: int) -> int:
    # Level L indicator = 01
    data = (0b01 << 3) | (mask_id & 0b111)
    rem = data << 10
    poly = 0b10100110111
    for shift in range(4, -1, -1):
        if rem & (1 << (shift + 10)):
            rem ^= poly << shift
    return ((data << 10) | rem) ^ 0b101010000010010


def _build_base_matrix(version: int) -> tuple[list[list[bool]], list[list[bool]]]:
    size, _, _, _, align_centers = _VERSION_SPECS[version]
    modules = [[False] * size for _ in range(size)]
    is_func = [[False] * size for _ in range(size)]

    def _set_func(r: int, c: int, dark: bool) -> None:
        if 0 <= r < size and 0 <= c < size:
            modules[r][c] = dark
            is_func[r][c] = True

    def _place_finder(top: int, left: int) -> None:
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = top + dr, left + dc
                if 0 <= r < size and 0 <= c < size:
                    in_outer = 0 <= dr <= 6 and 0 <= dc <= 6
                    on_border = dr in (0, 6) or dc in (0, 6)
                    in_inner = 2 <= dr <= 4 and 2 <= dc <= 4
                    _set_func(r, c, in_outer and (on_border or in_inner))

    _place_finder(0, 0)
    _place_finder(0, size - 7)
    _place_finder(size - 7, 0)

    # Timing patterns
    for i in range(8, size - 8):
        dark = i % 2 == 0
        _set_func(6, i, dark)
        _set_func(i, 6, dark)

    # Alignment patterns
    for r_center in align_centers:
        for c_center in align_centers:
            if (r_center == 6 and c_center == 6) or (r_center == 6 and c_center == size - 7) or (r_center == size - 7 and c_center == 6):
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dark = max(abs(dr), abs(dc)) in (0, 2)
                    _set_func(r_center + dr, c_center + dc, dark)

    # Reserve format info strips & dark module
    for i in range(9):
        if i != 6:
            is_func[8][i] = True
            is_func[i][8] = True
    for i in range(8):
        is_func[8][size - 1 - i] = True
        is_func[size - 1 - i][8] = True
    _set_func(4 * version + 9, 8, True)

    return modules, is_func


def _write_format_bits(modules: list[list[bool]], fmt: int) -> None:
    size = len(modules)
    # Bit 0 is LSB, bit 14 is MSB
    # Copy 1 around top-left
    coords1 = [
        (8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8),
        (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8),
    ]
    for idx, (r, c) in enumerate(coords1):
        modules[r][c] = bool((fmt >> (14 - idx)) & 1)

    # Copy 2 split between bottom-left and top-right
    for idx in range(7):
        modules[size - 1 - idx][8] = bool((fmt >> (14 - idx)) & 1)
    for idx in range(8):
        modules[8][size - 8 + idx] = bool((fmt >> (7 - idx)) & 1)


def _mask_condition(mask_id: int, r: int, c: int) -> bool:
    if mask_id == 0:
        return (r + c) % 2 == 0
    if mask_id == 1:
        return r % 2 == 0
    if mask_id == 2:
        return c % 3 == 0
    if mask_id == 3:
        return (r + c) % 3 == 0
    if mask_id == 4:
        return ((r // 2) + (c // 3)) % 2 == 0
    if mask_id == 5:
        return ((r * c) % 2) + ((r * c) % 3) == 0
    if mask_id == 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
    return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0


def _penalty_score(modules: list[list[bool]]) -> int:
    size = len(modules)
    score = 0
    # Rule 1: runs of 5+ same color
    for r in range(size):
        run = 1
        for c in range(1, size):
            if modules[r][c] == modules[r][c - 1]:
                run += 1
                if run == 5:
                    score += 3
                elif run > 5:
                    score += 1
            else:
                run = 1
    for c in range(size):
        run = 1
        for r in range(1, size):
            if modules[r][c] == modules[r - 1][c]:
                run += 1
                if run == 5:
                    score += 3
                elif run > 5:
                    score += 1
            else:
                run = 1
    # Rule 2: 2x2 blocks
    for r in range(size - 1):
        for c in range(size - 1):
            v = modules[r][c]
            if v == modules[r][c + 1] == modules[r + 1][c] == modules[r + 1][c + 1]:
                score += 3
    # Rule 4: dark/light balance
    dark = sum(1 for row in modules for cell in row if cell)
    pct = (dark * 100) // (size * size)
    score += abs(pct - 50) // 5 * 10
    return score


def generate_qr_matrix(text: str) -> list[list[bool]]:
    """Generate a scannable QR code boolean matrix (True = dark module) for UTF-8 text."""
    payload = text.encode("utf-8")
    version = _select_version(len(payload))
    size, data_cw, ec_len, num_blocks, _ = _VERSION_SPECS[version]
    data = _encode_data_codewords(payload, data_cw)
    all_cw = _interleave_codewords(data, ec_len, num_blocks)

    all_bits: list[bool] = []
    for cw in all_cw:
        for shift in range(7, -1, -1):
            all_bits.append(bool((cw >> shift) & 1))

    base, is_func = _build_base_matrix(version)

    # Zig-zag data placement
    bit_idx = 0
    upward = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for dc in (0, -1):
                c = col + dc
                if not is_func[r][c]:
                    base[r][c] = all_bits[bit_idx] if bit_idx < len(all_bits) else False
                    bit_idx += 1
        upward = not upward
        col -= 2

    best_matrix: list[list[bool]] | None = None
    best_penalty = 10**9
    for mask_id in range(8):
        cand = [row[:] for row in base]
        for r in range(size):
            for c in range(size):
                if not is_func[r][c] and _mask_condition(mask_id, r, c):
                    cand[r][c] = not cand[r][c]
        _write_format_bits(cand, _format_bits_l(mask_id))
        pen = _penalty_score(cand)
        if pen < best_penalty:
            best_penalty = pen
            best_matrix = cand

    assert best_matrix is not None
    return best_matrix


def generate_qr_svg(text: str, *, quiet_zone: int = 4) -> str:
    """Render a crisp, high-contrast SVG QR code for `text`."""
    matrix = generate_qr_matrix(text)
    size = len(matrix)
    vb = size + quiet_zone * 2
    rects: list[str] = []
    for r, row in enumerate(matrix):
        c = 0
        while c < size:
            if row[c]:
                start = c
                while c < size and row[c]:
                    c += 1
                rects.append(f'<rect x="{start + quiet_zone}" y="{r + quiet_zone}" width="{c - start}" height="1"/>')
            else:
                c += 1
    body = "".join(rects)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {vb} {vb}" '
        f'shape-rendering="crispEdges" role="img" aria-label="QR Code">'
        f'<rect width="{vb}" height="{vb}" fill="#ffffff"/>'
        f'<g fill="#111827">{body}</g>'
        f"</svg>"
    )
