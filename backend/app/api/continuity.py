"""API routes for Continuity Pack: MAP/REDUCE pipeline, Characters, Relationships Review Queue, XML & Relevant Context."""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Response, status

from app.core.database import db_session
from app.core.event_bus import event_bus
from app.core.gemini_pool import NoAvailableSlotsError
from app.core.job_manager import DuplicateJobError, background_job_manager
from app.models.schemas import (
    BackgroundJobResponse,
    CharacterCreate,
    CharacterUpdate,
    CharacterWithStateResponse,
    ContinuityStatusResponse,
    MapPhaseRequest,
    ReducePhaseRequest,
    RelationshipApproveRequest,
    RelationshipBulkApproveRequest,
    RelationshipCreate,
    RelationshipResolveProposalRequest,
    RelationshipResponse,
    RelationshipUpdate,
    RelevantContextRequest,
    RelevantContextResponse,
    VolumeCharacterStateUpdate,
)
from app.services.continuity_service import (
    MISSING_REVERSE_PREFIX,
    build_relevant_context,
    get_continuity_status,
    render_continuity_xml,
    resolve_relationships_for_volume,
    run_map_phase,
    run_reduce_and_merge,
    sync_characters_from_glossary,
)
from app.services.languages.base import normalize_term_key

router = APIRouter(prefix="/api", tags=["continuity"])


def _parse_aliases(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(x).strip() for x in parsed if str(x).strip()]
    except (ValueError, TypeError):
        pass
    return []


def _row_to_relationship(
    row: sqlite3.Row,
    all_pairs: set[tuple[int, int]] | None = None,
    *,
    max_volume: int | None = None,
) -> RelationshipResponse:
    src_id = int(row["source_char_id"])
    tgt_id = int(row["target_char_id"])
    notes = str(row["notes"] or "")
    has_missing_tag = notes.startswith(MISSING_REVERSE_PREFIX)
    missing_counterpart = all_pairs is not None and (tgt_id, src_id) not in all_pairs
    keys = row.keys()
    prop_rtas_raw = row["proposed_rtas"] if "proposed_rtas" in keys else None
    prop_vol_raw = row["proposed_vol"] if "proposed_vol" in keys else None
    hide_future_proposal = (
        max_volume is not None
        and prop_vol_raw is not None
        and int(prop_vol_raw) > max_volume
    )
    return RelationshipResponse(
        id=int(row["id"]),
        series_id=int(row["series_id"]),
        source_char_id=src_id,
        target_char_id=tgt_id,
        valid_from_vol=int(row["valid_from_vol"] or 1) if "valid_from_vol" in keys else 1,
        source_name=str(row["source_name"]),
        source_canonical=str(row["source_canonical"]),
        target_name=str(row["target_name"]),
        target_canonical=str(row["target_canonical"]),
        pair_pronoun=str(row["pair_pronoun"] or ""),
        narrative_pronoun=str(row["narrative_pronoun"] or "") if "narrative_pronoun" in keys else "",
        condition_note=str(row["condition_note"] or "") if "condition_note" in keys else "",
        rtas_score=float(row["rtas_score"] or 3.5),
        notes=notes,
        evidence_quote=str(row["evidence_quote"] or ""),
        needs_review=bool(row["needs_review"]),
        is_locked=bool(row["is_locked"]),
        is_missing_reverse=has_missing_tag or missing_counterpart,
        last_updated_vol=int(row["last_updated_vol"] or 1),
        proposed_pair=(
            ""
            if hide_future_proposal
            else (str(row["proposed_pair"] or "") if "proposed_pair" in keys else "")
        ),
        proposed_rtas=(
            None
            if hide_future_proposal or prop_rtas_raw is None
            else float(prop_rtas_raw)
        ),
        proposed_reason=(
            ""
            if hide_future_proposal
            else (str(row["proposed_reason"] or "") if "proposed_reason" in keys else "")
        ),
        proposed_vol=(
            None
            if hide_future_proposal or prop_vol_raw is None
            else int(prop_vol_raw)
        ),
    )


# ---------- Pipeline Status, MAP & REDUCE ----------

@router.get(
    "/volumes/{volume_id}/continuity/status",
    response_model=ContinuityStatusResponse,
)
def continuity_status(volume_id: int) -> ContinuityStatusResponse:
    try:
        data = get_continuity_status(volume_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return ContinuityStatusResponse(**data)


def _resolve_volume_meta(volume_id: int) -> tuple[int, str]:
    with db_session() as conn:
        row = conn.execute(
            """
            SELECT v.series_id, v.volume_number, v.title, s.title AS series_title
            FROM volumes v JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
        vol_label = (row["title"] or "").strip() or f"Tập {row['volume_number']}"
        return int(row["series_id"]), f"{row['series_title']} · {vol_label}"


@router.post(
    "/volumes/{volume_id}/continuity/map",
    response_model=BackgroundJobResponse,
)
def trigger_map_phase(
    volume_id: int,
    payload: MapPhaseRequest | None = None,
    background: bool = Query(default=True),
) -> BackgroundJobResponse:
    req = payload or MapPhaseRequest()
    series_id, label = _resolve_volume_meta(volume_id)
    title = f"Phân tích từng chương · {label}"

    def _worker(progress_cb):
        res = run_map_phase(
            volume_id,
            force_rerun=req.force_rerun,
            chapter_ids=req.chapter_ids,
            model_override=req.model_override,
            thinking_level=req.thinking_level,
            progress_cb=progress_cb,
        )
        event_bus.publish("continuity_updated", {"series_id": series_id, "volume_id": volume_id})
        return res

    try:
        if background:
            job = background_job_manager.submit_background(
                job_type="continuity_map",
                series_id=series_id,
                volume_id=volume_id,
                title=title,
                worker_fn=_worker,
                initial_message="Đang chuẩn bị phân tích hội thoại từng chương...",
            )
            return BackgroundJobResponse(**job)
        result = background_job_manager.run_sync_tracked(
            job_type="continuity_map",
            series_id=series_id,
            volume_id=volume_id,
            title=title,
            worker_fn=_worker,
        )
        return BackgroundJobResponse(
            job_id="sync",
            job_type="continuity_map",
            title=title,
            series_id=series_id,
            volume_id=volume_id,
            status="completed",
            progress_current=int(result.get("total_chapters", 0)),
            progress_total=int(result.get("total_chapters", 0)),
            message="Hoàn tất.",
            started_at=0.0,
            finished_at=0.0,
            result=result,
        )
    except DuplicateJobError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except NoAvailableSlotsError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Lỗi khi chạy Phân tích từng chương: {exc}")


@router.post(
    "/volumes/{volume_id}/continuity/reduce",
    response_model=BackgroundJobResponse,
)
def trigger_reduce_phase(
    volume_id: int,
    payload: ReducePhaseRequest | None = None,
    background: bool = Query(default=True),
) -> BackgroundJobResponse:
    req = payload or ReducePhaseRequest()
    series_id, label = _resolve_volume_meta(volume_id)
    title = f"Tổng hợp nhân vật & xưng hô · {label}"

    def _worker(progress_cb):
        res = run_reduce_and_merge(
            volume_id,
            skip_ai_summary=req.skip_ai_summary,
            model_override=req.model_override,
            thinking_level=req.thinking_level,
            progress_cb=progress_cb,
        )
        event_bus.publish("continuity_updated", {"series_id": series_id, "volume_id": volume_id})
        return res

    try:
        if background:
            job = background_job_manager.submit_background(
                job_type="continuity_reduce",
                series_id=series_id,
                volume_id=volume_id,
                title=title,
                worker_fn=_worker,
                initial_message="Đang tổng hợp nhân vật và cặp xưng hô của cả tập...",
            )
            return BackgroundJobResponse(**job)
        result = background_job_manager.run_sync_tracked(
            job_type="continuity_reduce",
            series_id=series_id,
            volume_id=volume_id,
            title=title,
            worker_fn=_worker,
        )
        return BackgroundJobResponse(
            job_id="sync",
            job_type="continuity_reduce",
            title=title,
            series_id=series_id,
            volume_id=volume_id,
            status="completed",
            progress_current=1,
            progress_total=1,
            message="Hoàn tất.",
            started_at=0.0,
            finished_at=0.0,
            result=result,
        )
    except DuplicateJobError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except NoAvailableSlotsError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Lỗi khi chạy Tổng hợp cả tập: {exc}")


# ---------- Characters & Volume Sub-Arc States ----------

@router.get(
    "/volumes/{volume_id}/characters",
    response_model=list[CharacterWithStateResponse],
)
def list_volume_characters(volume_id: int) -> list[CharacterWithStateResponse]:
    with db_session() as conn:
        vol = conn.execute(
            "SELECT id, series_id, volume_number FROM volumes WHERE id = ?", (volume_id,)
        ).fetchone()
        if vol is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
        series_id = int(vol["series_id"])
        vol_num = int(vol["volume_number"] or 1)
        rows = conn.execute(
            """
            SELECT c.*,
                   COALESCE(vcs.appearance, 'MENTIONED') AS appearance,
                   COALESCE(vcs.subarc, '') AS subarc,
                   COALESCE(vcs.current_state, '') AS current_state,
                   COALESCE(vcs.notes, '') AS state_notes,
                   CASE WHEN vcs.volume_id IS NOT NULL THEN 1 ELSE 0 END AS in_volume
            FROM characters c
            LEFT JOIN volume_character_states vcs
                ON vcs.character_id = c.id AND vcs.volume_id = ?
            WHERE c.series_id = ?
              AND COALESCE(c.first_seen_vol, 1) <= ?
            ORDER BY
                CASE WHEN COALESCE(c.first_seen_vol, 1) = ? THEN 0 ELSE 1 END,
                CASE WHEN vcs.appearance = 'ACTUAL' THEN 0
                     WHEN vcs.appearance = 'MENTIONED' THEN 1
                     ELSE 2 END,
                c.id ASC
            """,
            (volume_id, series_id, vol_num, vol_num),
        ).fetchall()

    return [
        CharacterWithStateResponse(
            id=int(r["id"]),
            series_id=int(r["series_id"]),
            canonical_name=str(r["canonical_name"]),
            display_name=str(r["display_name"]),
            ai_display_name=str(r["ai_display_name"] or r["display_name"]),
            ai_canonical_name=str(r["ai_canonical_name"] or r["canonical_name"]),
            aliases=_parse_aliases(r["aliases_json"]),
            archetype=str(r["archetype"] or "NORMAL"),
            default_pair=str(r["default_pair"] or "Tôi-Cậu"),
            rtas_baseline=float(r["rtas_baseline"] or 3.5),
            first_seen_vol=int(r["first_seen_vol"] or 1),
            appearance=str(r["appearance"]),
            subarc=str(r["subarc"]),
            current_state=str(r["current_state"]),
            state_notes=str(r["state_notes"]),
            in_volume=bool(r["in_volume"]),
        )
        for r in rows
    ]


@router.post(
    "/series/{series_id}/characters",
    response_model=CharacterWithStateResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_character(
    series_id: int, payload: CharacterCreate
) -> CharacterWithStateResponse:
    aliases_clean = [a.strip() for a in payload.aliases if a.strip()]
    aliases_json = json.dumps(aliases_clean, ensure_ascii=False)
    disp = payload.display_name.strip()

    with db_session() as conn:
        if conn.execute("SELECT id FROM series WHERE id = ?", (series_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
        first_seen_vol = 1
        if payload.volume_id is not None:
            vrow = conn.execute(
                "SELECT volume_number FROM volumes WHERE id = ?", (payload.volume_id,)
            ).fetchone()
            if vrow is not None:
                first_seen_vol = int(vrow["volume_number"] or 1)
        try:
            cur = conn.execute(
                """
                INSERT INTO characters (
                    series_id, canonical_name, display_name, ai_display_name, ai_canonical_name,
                    aliases_json, archetype, default_pair, rtas_baseline, first_seen_vol
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    series_id,
                    payload.canonical_name.strip(),
                    disp,
                    disp,
                    payload.canonical_name.strip(),
                    aliases_json,
                    payload.archetype.strip() or "NORMAL",
                    payload.default_pair.strip() or "Tôi-Cậu",
                    payload.rtas_baseline,
                    first_seen_vol,
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Nhân vật '{payload.canonical_name}' đã tồn tại trong bộ truyện này.",
            )
        char_id = int(cur.lastrowid)
        in_vol = False
        if payload.volume_id is not None:
            conn.execute(
                """
                INSERT OR REPLACE INTO volume_character_states (volume_id, character_id, appearance)
                VALUES (?, ?, ?)
                """,
                (payload.volume_id, char_id, payload.appearance),
            )
            in_vol = True

    return CharacterWithStateResponse(
        id=char_id,
        series_id=series_id,
        canonical_name=payload.canonical_name.strip(),
        display_name=disp,
        ai_display_name=disp,
        ai_canonical_name=payload.canonical_name.strip(),
        aliases=aliases_clean,
        archetype=payload.archetype.strip() or "NORMAL",
        default_pair=payload.default_pair.strip() or "Tôi-Cậu",
        rtas_baseline=payload.rtas_baseline,
        first_seen_vol=first_seen_vol,
        appearance=payload.appearance,
        subarc="",
        current_state="",
        state_notes="",
        in_volume=in_vol,
    )


@router.patch("/characters/{character_id}", response_model=dict[str, Any])
def update_character(character_id: int, payload: CharacterUpdate) -> dict[str, Any]:
    updates: list[str] = []
    params: list[Any] = []
    if payload.canonical_name is not None:
        cleaned_canon = payload.canonical_name.strip()
        if not cleaned_canon:
            raise HTTPException(
                status_code=400, detail="Tên gốc nhân vật không được để trống."
            )
        updates.append("canonical_name = ?")
        params.append(cleaned_canon)
    if payload.display_name is not None:
        cleaned_disp = payload.display_name.strip()
        if not cleaned_disp:
            raise HTTPException(
                status_code=400, detail="Tên hiển thị nhân vật không được để trống."
            )
        updates.append("display_name = ?")
        params.append(cleaned_disp)
    if payload.aliases is not None:
        cleaned = [a.strip() for a in payload.aliases if a.strip()]
        updates.append("aliases_json = ?")
        params.append(json.dumps(cleaned, ensure_ascii=False))
    if payload.archetype is not None:
        updates.append("archetype = ?")
        params.append(payload.archetype.strip() or "NORMAL")
    if payload.default_pair is not None:
        updates.append("default_pair = ?")
        params.append(payload.default_pair.strip())
    if payload.rtas_baseline is not None:
        updates.append("rtas_baseline = ?")
        params.append(payload.rtas_baseline)

    synced_glossary_count = 0
    with db_session() as conn:
        if conn.execute("SELECT id FROM characters WHERE id = ?", (character_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân vật.")
        if updates:
            params.append(character_id)
            try:
                conn.execute(f"UPDATE characters SET {', '.join(updates)} WHERE id = ?", params)
            except sqlite3.IntegrityError:
                raise HTTPException(
                    status_code=409,
                    detail=f"Tên gốc nhân vật '{payload.canonical_name.strip() if payload.canonical_name else ''}' đã tồn tại trong bộ truyện này.",
                )
        row = conn.execute("SELECT * FROM characters WHERE id = ?", (character_id,)).fetchone()

        if payload.sync_glossary and payload.display_name is not None and payload.display_name.strip():
            new_disp = payload.display_name.strip()
            canon_norm = normalize_term_key(str(row["canonical_name"] or "")).lower()
            gl_rows = conn.execute(
                "SELECT id, source_term, status FROM glossary_terms WHERE series_id = ?",
                (int(row["series_id"]),),
            ).fetchall()
            for gr in gl_rows:
                if normalize_term_key(str(gr["source_term"] or "")).lower() == canon_norm:
                    next_status = "translated" if str(gr["status"]) == "new" else str(gr["status"])
                    conn.execute(
                        "UPDATE glossary_terms SET vi_term = ?, status = ? WHERE id = ?",
                        (new_disp, next_status, int(gr["id"])),
                    )
                    synced_glossary_count += 1

    return {
        "id": int(row["id"]),
        "series_id": int(row["series_id"]),
        "canonical_name": row["canonical_name"],
        "display_name": row["display_name"],
        "ai_display_name": str(row["ai_display_name"] or row["display_name"]),
        "ai_canonical_name": str(row["ai_canonical_name"] or row["canonical_name"]),
        "aliases": _parse_aliases(row["aliases_json"]),
        "archetype": row["archetype"],
        "default_pair": row["default_pair"],
        "rtas_baseline": float(row["rtas_baseline"]),
        "synced_glossary_count": synced_glossary_count,
    }


@router.post(
    "/series/{series_id}/characters/sync-from-glossary",
    response_model=dict[str, int],
)
def sync_series_characters_from_glossary(series_id: int) -> dict[str, int]:
    try:
        return sync_characters_from_glossary(series_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@router.delete("/characters/{character_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_character(character_id: int) -> None:
    with db_session() as conn:
        cur = conn.execute("DELETE FROM characters WHERE id = ?", (character_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân vật.")


@router.put(
    "/volumes/{volume_id}/characters/{character_id}/state",
    response_model=dict[str, Any],
)
def upsert_volume_character_state(
    volume_id: int, character_id: int, payload: VolumeCharacterStateUpdate
) -> dict[str, Any]:
    with db_session() as conn:
        if conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
        if conn.execute("SELECT id FROM characters WHERE id = ?", (character_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân vật.")

        existing = conn.execute(
            "SELECT * FROM volume_character_states WHERE volume_id = ? AND character_id = ?",
            (volume_id, character_id),
        ).fetchone()
        appearance = payload.appearance or (existing["appearance"] if existing else "ACTUAL")
        subarc = payload.subarc if payload.subarc is not None else (existing["subarc"] if existing else "")
        current_state = (
            payload.current_state
            if payload.current_state is not None
            else (existing["current_state"] if existing else "")
        )
        notes = payload.notes if payload.notes is not None else (existing["notes"] if existing else "")

        conn.execute(
            """
            INSERT INTO volume_character_states (
                volume_id, character_id, appearance, subarc, current_state, notes
            )
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(volume_id, character_id) DO UPDATE SET
                appearance = excluded.appearance,
                subarc = excluded.subarc,
                current_state = excluded.current_state,
                notes = excluded.notes
            """,
            (volume_id, character_id, appearance, subarc, current_state, notes),
        )

    return {
        "volume_id": volume_id,
        "character_id": character_id,
        "appearance": appearance,
        "subarc": subarc,
        "current_state": current_state,
        "notes": notes,
    }


# ---------- Relationships & Pronoun Review Queue ----------

@router.get(
    "/series/{series_id}/relationships",
    response_model=list[RelationshipResponse],
)
def list_relationships(
    series_id: int,
    needs_review: bool | None = Query(default=None),
    is_locked: bool | None = Query(default=None),
    volume_number: int | None = Query(default=None, ge=1),
) -> list[RelationshipResponse]:
    with db_session() as conn:
        if conn.execute("SELECT id FROM series WHERE id = ?", (series_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")

        if volume_number is not None:
            resolved = resolve_relationships_for_volume(conn, series_id, volume_number)
            all_pairs = {
                (int(r["source_char_id"]), int(r["target_char_id"]))
                for r in resolved
            }
            filtered = []
            for r in resolved:
                if needs_review is not None and bool(r["needs_review"]) != needs_review:
                    continue
                if is_locked is not None and bool(r["is_locked"]) != is_locked:
                    continue
                filtered.append(r)
            filtered.sort(
                key=lambda r: (
                    0
                    if (
                        r["proposed_vol"] is not None
                        and int(r["proposed_vol"]) <= volume_number
                    )
                    else 1,
                    0 if r["needs_review"] else 1,
                    0 if r["is_locked"] else 1,
                    int(r["id"]),
                )
            )
            return [
                _row_to_relationship(r, all_pairs, max_volume=volume_number)
                for r in filtered
            ]

        all_pairs = {
            (int(r["source_char_id"]), int(r["target_char_id"]))
            for r in conn.execute(
                "SELECT source_char_id, target_char_id FROM relationships WHERE series_id = ?",
                (series_id,),
            ).fetchall()
        }

        clauses = ["r.series_id = ?"]
        params: list[Any] = [series_id]
        if needs_review is not None:
            clauses.append("r.needs_review = ?")
            params.append(1 if needs_review else 0)
        if is_locked is not None:
            clauses.append("r.is_locked = ?")
            params.append(1 if is_locked else 0)

        rows = conn.execute(
            f"""
            SELECT r.*,
                   sc.display_name AS source_name,
                   sc.canonical_name AS source_canonical,
                   tc.display_name AS target_name,
                   tc.canonical_name AS target_canonical
            FROM relationships r
            JOIN characters sc ON sc.id = r.source_char_id
            JOIN characters tc ON tc.id = r.target_char_id
            WHERE {' AND '.join(clauses)}
            ORDER BY CASE WHEN r.proposed_vol IS NOT NULL THEN 0 ELSE 1 END,
                     r.needs_review DESC, r.is_locked DESC, r.id ASC
            """,
            params,
        ).fetchall()

    return [_row_to_relationship(r, all_pairs) for r in rows]


@router.post(
    "/series/{series_id}/relationships",
    response_model=RelationshipResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_relationship(
    series_id: int, payload: RelationshipCreate
) -> RelationshipResponse:
    if payload.source_char_id == payload.target_char_id:
        raise HTTPException(
            status_code=400, detail="Nhân vật nói và nhân vật nghe không thể giống nhau."
        )
    with db_session() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO relationships (
                    series_id, source_char_id, target_char_id, valid_from_vol,
                    pair_pronoun, narrative_pronoun, condition_note,
                    rtas_score, notes, evidence_quote,
                    needs_review, is_locked, last_updated_vol
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    series_id,
                    payload.source_char_id,
                    payload.target_char_id,
                    payload.valid_from_vol,
                    payload.pair_pronoun.strip(),
                    payload.narrative_pronoun.strip(),
                    payload.condition_note.strip(),
                    payload.rtas_score,
                    payload.notes.strip(),
                    payload.evidence_quote.strip(),
                    1 if payload.needs_review else 0,
                    1 if payload.is_locked else 0,
                    payload.last_updated_vol,
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(
                status_code=409,
                detail="Cặp quan hệ có hướng này đã tồn tại tại mốc tập này.",
            )
        row = conn.execute(
            """
            SELECT r.*,
                   sc.display_name AS source_name,
                   sc.canonical_name AS source_canonical,
                   tc.display_name AS target_name,
                   tc.canonical_name AS target_canonical
            FROM relationships r
            JOIN characters sc ON sc.id = r.source_char_id
            JOIN characters tc ON tc.id = r.target_char_id
            WHERE r.id = ?
            """,
            (cur.lastrowid,),
        ).fetchone()
        all_pairs = {
            (int(r["source_char_id"]), int(r["target_char_id"]))
            for r in conn.execute(
                "SELECT source_char_id, target_char_id FROM relationships WHERE series_id = ?",
                (series_id,),
            ).fetchall()
        }
    return _row_to_relationship(row, all_pairs)


@router.patch("/relationships/{rel_id}", response_model=RelationshipResponse)
def update_relationship(
    rel_id: int, payload: RelationshipUpdate
) -> RelationshipResponse:
    updates: list[str] = []
    params: list[Any] = []
    if payload.pair_pronoun is not None:
        updates.append("pair_pronoun = ?")
        params.append(payload.pair_pronoun.strip())
    if payload.narrative_pronoun is not None:
        updates.append("narrative_pronoun = ?")
        params.append(payload.narrative_pronoun.strip())
    if payload.condition_note is not None:
        updates.append("condition_note = ?")
        params.append(payload.condition_note.strip())
    if payload.rtas_score is not None:
        updates.append("rtas_score = ?")
        params.append(payload.rtas_score)
    if payload.notes is not None:
        updates.append("notes = ?")
        params.append(payload.notes.strip())
    if payload.evidence_quote is not None:
        updates.append("evidence_quote = ?")
        params.append(payload.evidence_quote.strip())
    if payload.needs_review is not None:
        updates.append("needs_review = ?")
        params.append(1 if payload.needs_review else 0)
    if payload.is_locked is not None:
        updates.append("is_locked = ?")
        params.append(1 if payload.is_locked else 0)

    with db_session() as conn:
        existing = conn.execute(
            "SELECT id, series_id FROM relationships WHERE id = ?", (rel_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy cặp quan hệ.")
        if updates:
            params.append(rel_id)
            conn.execute(f"UPDATE relationships SET {', '.join(updates)} WHERE id = ?", params)

        row = conn.execute(
            """
            SELECT r.*,
                   sc.display_name AS source_name,
                   sc.canonical_name AS source_canonical,
                   tc.display_name AS target_name,
                   tc.canonical_name AS target_canonical
            FROM relationships r
            JOIN characters sc ON sc.id = r.source_char_id
            JOIN characters tc ON tc.id = r.target_char_id
            WHERE r.id = ?
            """,
            (rel_id,),
        ).fetchone()
        all_pairs = {
            (int(r["source_char_id"]), int(r["target_char_id"]))
            for r in conn.execute(
                "SELECT source_char_id, target_char_id FROM relationships WHERE series_id = ?",
                (int(existing["series_id"]),),
            ).fetchall()
        }
    return _row_to_relationship(row, all_pairs)


@router.post("/relationships/{rel_id}/approve", response_model=RelationshipResponse)
def approve_relationship(
    rel_id: int, payload: RelationshipApproveRequest | None = None
) -> RelationshipResponse:
    req = payload or RelationshipApproveRequest()
    with db_session() as conn:
        existing = conn.execute(
            "SELECT * FROM relationships WHERE id = ?", (rel_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy cặp quan hệ.")

        pair_val = (
            req.pair_pronoun.strip()
            if req.pair_pronoun is not None
            else str(existing["pair_pronoun"] or "").strip()
        )
        narr_val = (
            req.narrative_pronoun.strip()
            if req.narrative_pronoun is not None
            else str(existing["narrative_pronoun"] or "").strip()
        )
        cond_val = (
            req.condition_note.strip()
            if req.condition_note is not None
            else str(existing["condition_note"] or "").strip()
        )
        notes_val = (
            req.notes.strip()
            if req.notes is not None
            else str(existing["notes"] or "").replace(MISSING_REVERSE_PREFIX, "").strip()
        )
        conn.execute(
            """
            UPDATE relationships
            SET pair_pronoun = ?,
                narrative_pronoun = ?,
                condition_note = ?,
                notes = ?,
                needs_review = 0,
                is_locked = CASE WHEN ? = 1 THEN 1 ELSE is_locked END,
                proposed_pair = '',
                proposed_rtas = NULL,
                proposed_reason = '',
                proposed_vol = NULL
            WHERE id = ?
            """,
            (pair_val, narr_val, cond_val, notes_val, 1 if req.is_locked else 0, rel_id),
        )
        row = conn.execute(
            """
            SELECT r.*,
                   sc.display_name AS source_name,
                   sc.canonical_name AS source_canonical,
                   tc.display_name AS target_name,
                   tc.canonical_name AS target_canonical
            FROM relationships r
            JOIN characters sc ON sc.id = r.source_char_id
            JOIN characters tc ON tc.id = r.target_char_id
            WHERE r.id = ?
            """,
            (rel_id,),
        ).fetchone()
        all_pairs = {
            (int(r["source_char_id"]), int(r["target_char_id"]))
            for r in conn.execute(
                "SELECT source_char_id, target_char_id FROM relationships WHERE series_id = ?",
                (int(existing["series_id"]),),
            ).fetchall()
        }
    return _row_to_relationship(row, all_pairs)


@router.post("/relationships/bulk-approve", response_model=dict[str, int])
def bulk_approve_relationships(
    payload: RelationshipBulkApproveRequest,
) -> dict[str, int]:
    if not payload.relationship_ids:
        return {"updated": 0}
    placeholders = ",".join("?" for _ in payload.relationship_ids)
    with db_session() as conn:
        cur = conn.execute(
            f"""
            UPDATE relationships
            SET needs_review = 0,
                is_locked = CASE WHEN ? = 1 THEN 1 ELSE is_locked END
            WHERE id IN ({placeholders})
            """,
            [1 if payload.is_locked else 0, *payload.relationship_ids],
        )
    return {"updated": cur.rowcount}


@router.post(
    "/relationships/{rel_id}/resolve-proposal",
    response_model=RelationshipResponse,
)
def resolve_relationship_proposal(
    rel_id: int, payload: RelationshipResolveProposalRequest
) -> RelationshipResponse:
    with db_session() as conn:
        existing = conn.execute(
            "SELECT * FROM relationships WHERE id = ?", (rel_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy cặp quan hệ.")

        series_id = int(existing["series_id"])
        src_id = int(existing["source_char_id"])
        tgt_id = int(existing["target_char_id"])
        old_valid_vol = int(existing["valid_from_vol"] or 1)
        target_vol = int(
            existing["proposed_vol"]
            or existing["last_updated_vol"]
            or old_valid_vol
        )
        next_pair = (
            payload.pair_pronoun.strip()
            if payload.pair_pronoun is not None
            else (
                str(existing["proposed_pair"] or "").strip()
                or str(existing["pair_pronoun"] or "").strip()
            )
        )
        next_rtas = (
            float(payload.rtas_score)
            if payload.rtas_score is not None
            else (
                float(existing["proposed_rtas"])
                if existing["proposed_rtas"] is not None
                else float(existing["rtas_score"] or 3.5)
            )
        )
        next_narr = (
            payload.narrative_pronoun.strip()
            if payload.narrative_pronoun is not None
            else str(existing["narrative_pronoun"] or "").strip()
        )
        next_cond = (
            payload.condition_note.strip()
            if payload.condition_note is not None
            else str(existing["condition_note"] or "").strip()
        )
        next_notes = (
            payload.notes.strip()
            if payload.notes is not None
            else (
                str(existing["proposed_reason"] or "").strip()
                or str(existing["notes"] or "").strip()
            )
        )
        result_id = rel_id

        if payload.action == "apply_from_vol":
            conn.execute(
                """
                UPDATE relationships
                SET proposed_pair = '',
                    proposed_rtas = NULL,
                    proposed_reason = '',
                    proposed_vol = NULL,
                    needs_review = 0
                WHERE id = ?
                """,
                (rel_id,),
            )
            if target_vol <= old_valid_vol:
                conn.execute(
                    """
                    UPDATE relationships
                    SET pair_pronoun = ?,
                        narrative_pronoun = ?,
                        condition_note = ?,
                        rtas_score = ?,
                        notes = ?,
                        needs_review = 0,
                        is_locked = CASE WHEN ? = 1 THEN 1 ELSE is_locked END,
                        last_updated_vol = ?
                    WHERE id = ?
                    """,
                    (
                        next_pair,
                        next_narr,
                        next_cond,
                        next_rtas,
                        next_notes,
                        1 if payload.is_locked else 0,
                        max(int(existing["last_updated_vol"] or 1), target_vol),
                        rel_id,
                    ),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO relationships (
                        series_id, source_char_id, target_char_id, valid_from_vol,
                        pair_pronoun, narrative_pronoun, condition_note,
                        rtas_score, notes, evidence_quote,
                        needs_review, is_locked, last_updated_vol,
                        proposed_pair, proposed_rtas, proposed_reason, proposed_vol
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '', NULL, '', NULL)
                    ON CONFLICT(series_id, source_char_id, target_char_id, valid_from_vol) DO UPDATE SET
                        pair_pronoun = excluded.pair_pronoun,
                        narrative_pronoun = excluded.narrative_pronoun,
                        condition_note = excluded.condition_note,
                        rtas_score = excluded.rtas_score,
                        notes = excluded.notes,
                        needs_review = 0,
                        is_locked = CASE WHEN excluded.is_locked = 1 THEN 1 ELSE relationships.is_locked END,
                        last_updated_vol = excluded.last_updated_vol,
                        proposed_pair = '',
                        proposed_rtas = NULL,
                        proposed_reason = '',
                        proposed_vol = NULL
                    """,
                    (
                        series_id,
                        src_id,
                        tgt_id,
                        target_vol,
                        next_pair,
                        next_narr,
                        next_cond,
                        next_rtas,
                        next_notes,
                        str(existing["evidence_quote"] or ""),
                        1 if payload.is_locked else 0,
                        target_vol,
                    ),
                )
                created = conn.execute(
                    """
                    SELECT id FROM relationships
                    WHERE series_id = ? AND source_char_id = ? AND target_char_id = ? AND valid_from_vol = ?
                    """,
                    (series_id, src_id, tgt_id, target_vol),
                ).fetchone()
                if created is not None:
                    result_id = int(created["id"])
        elif payload.action == "update_all":
            conn.execute(
                """
                UPDATE relationships
                SET pair_pronoun = ?,
                    narrative_pronoun = ?,
                    condition_note = ?,
                    rtas_score = ?,
                    notes = ?,
                    needs_review = 0,
                    is_locked = CASE WHEN ? = 1 THEN 1 ELSE is_locked END,
                    last_updated_vol = MAX(last_updated_vol, ?),
                    proposed_pair = '',
                    proposed_rtas = NULL,
                    proposed_reason = '',
                    proposed_vol = NULL
                WHERE id = ?
                """,
                (
                    next_pair,
                    next_narr,
                    next_cond,
                    next_rtas,
                    next_notes,
                    1 if payload.is_locked else 0,
                    target_vol,
                    rel_id,
                ),
            )
        else:  # keep_old
            conn.execute(
                """
                UPDATE relationships
                SET needs_review = 0,
                    proposed_pair = '',
                    proposed_rtas = NULL,
                    proposed_reason = '',
                    proposed_vol = NULL
                WHERE id = ?
                """,
                (rel_id,),
            )

        row = conn.execute(
            """
            SELECT r.*,
                   sc.display_name AS source_name,
                   sc.canonical_name AS source_canonical,
                   tc.display_name AS target_name,
                   tc.canonical_name AS target_canonical
            FROM relationships r
            JOIN characters sc ON sc.id = r.source_char_id
            JOIN characters tc ON tc.id = r.target_char_id
            WHERE r.id = ?
            """,
            (result_id,),
        ).fetchone()
        all_pairs = {
            (int(r["source_char_id"]), int(r["target_char_id"]))
            for r in conn.execute(
                "SELECT source_char_id, target_char_id FROM relationships WHERE series_id = ?",
                (series_id,),
            ).fetchall()
        }
    return _row_to_relationship(row, all_pairs)


@router.delete("/relationships/{rel_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_relationship(rel_id: int) -> None:
    with db_session() as conn:
        cur = conn.execute("DELETE FROM relationships WHERE id = ?", (rel_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Không tìm thấy cặp quan hệ.")


# ---------- Deterministic XML & Relevant Context ----------

@router.get("/volumes/{volume_id}/continuity/xml")
def get_continuity_xml(
    volume_id: int,
    download: bool = Query(default=False),
) -> Response:
    try:
        filename, xml_text = render_continuity_xml(volume_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))

    headers: dict[str, str] = {}
    if download:
        headers["Content-Disposition"] = f'attachment; filename="{filename}"'
    return Response(
        content=xml_text.encode("utf-8"),
        media_type="application/xml; charset=utf-8",
        headers=headers,
    )


@router.post(
    "/volumes/{volume_id}/continuity/relevant-context",
    response_model=RelevantContextResponse,
)
def preview_relevant_context(
    volume_id: int, payload: RelevantContextRequest
) -> RelevantContextResponse:
    try:
        data = build_relevant_context(volume_id, payload.chapter_text)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return RelevantContextResponse(**data)
