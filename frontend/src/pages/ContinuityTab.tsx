import {
  AlertTriangle,
  ArrowRight,
  Check,
  Code2,
  Copy,
  Download,
  GitMerge,
  Loader2,
  Lock,
  MessageSquareQuote,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Unlock,
  Users,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActionMenu } from '../components/ActionMenu'
import { PronounCombobox } from '../components/PronounCombobox'
import { TaskModelSelector } from '../components/TaskModelSelector'
import {
  approveRelationship,
  createCharacter,
  createRelationship,
  deleteCharacter,
  deleteRelationship,
  extractErrorMessage,
  fetchContinuityStatus,
  fetchContinuityXml,
  fetchRelationships,
  fetchVolumeCharacters,
  getContinuityXmlDownloadUrl,
  resolveRelationshipProposal,
  runMapPhaseApi,
  runReducePhaseApi,
  syncCharactersFromGlossary,
  updateCharacter,
  updateRelationship,
  upsertVolumeCharacterState,
} from '../lib/api'
import type {
  BackgroundJobItem,
  CharacterAppearance,
  CharacterWithState,
  ContinuityStatus,
  RelationshipItem,
  Series,
  Volume,
} from '../types'
import {
  ARCHETYPE_LABELS,
  CHARACTER_ARCHETYPES,
  formatVolumeLabel,
} from '../types'

function normalizeSearchText(text: string): string {
  return (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim()
}

const CONTINUITY_SUBTAB_KEY = 'ln-studio-subtab:characters'
const CHAR_GLOSSARY_SYNC_KEY = 'ln-studio-char-glossary-sync'

function loadSavedContinuitySubTab(): ContinuitySubTab {
  if (typeof window === 'undefined') return 'review'
  try {
    const raw = window.localStorage.getItem(CONTINUITY_SUBTAB_KEY)
    if (raw === 'roster' || raw === 'review' || raw === 'xml') return raw
  } catch {
    // ignore
  }
  return 'review'
}

function loadTwoWaySyncPref(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = window.localStorage.getItem(CHAR_GLOSSARY_SYNC_KEY)
    if (raw === null) return true
    return raw === '1'
  } catch {
    return true
  }
}

interface ContinuityTabProps {
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onBackToDashboard: () => void
  runningJobs?: BackgroundJobItem[]
  recentJobs?: BackgroundJobItem[]
  onRefreshJobs?: () => Promise<void> | void
}

type ContinuitySubTab = 'roster' | 'review' | 'xml'
type RosterFilter = 'all' | 'new_in_vol' | 'previous_vols'
type ReviewFilter =
  | 'needs_review'
  | 'proposals'
  | 'missing_reverse'
  | 'locked'
  | 'all'

export function ContinuityTab({
  selectedSeries,
  selectedVolume,
  onBackToDashboard,
  runningJobs = [],
  recentJobs = [],
  onRefreshJobs,
}: ContinuityTabProps) {
  const [subTab, setSubTab] = useState<ContinuitySubTab>(
    loadSavedContinuitySubTab,
  )
  const [twoWaySync, setTwoWaySync] = useState<boolean>(loadTwoWaySyncPref)
  const [syncingGlossary, setSyncingGlossary] = useState(false)

  useEffect(() => {
    try {
      window.localStorage.setItem(CONTINUITY_SUBTAB_KEY, subTab)
    } catch {
      // ignore
    }
  }, [subTab])

  useEffect(() => {
    try {
      window.localStorage.setItem(CHAR_GLOSSARY_SYNC_KEY, twoWaySync ? '1' : '0')
    } catch {
      // ignore
    }
  }, [twoWaySync])

  const [statusInfo, setStatusInfo] = useState<ContinuityStatus | null>(null)
  const [characters, setCharacters] = useState<CharacterWithState[]>([])
  const [relationships, setRelationships] = useState<RelationshipItem[]>([])
  const [xmlContent, setXmlContent] = useState('')
  const [loading, setLoading] = useState(false)
  const loadSeqRef = useRef(0)

  // Pipeline buttons — derived from centralized BackgroundJobManager so switching tabs preserves state!
  const [modelOverride, setModelOverride] = useState('')
  const [submittingMap, setSubmittingMap] = useState(false)
  const [submittingReduce, setSubmittingReduce] = useState(false)
  const handledJobIdsRef = useRef<Set<string>>(new Set())
  const mountedAtSecRef = useRef<number>(Date.now() / 1000)

  const activeMapJob = useMemo(
    () =>
      runningJobs.find(
        (j) =>
          j.job_type === 'continuity_map' &&
          j.volume_id === (selectedVolume?.id ?? -1),
      ) ?? null,
    [runningJobs, selectedVolume?.id],
  )
  const activeReduceJob = useMemo(
    () =>
      runningJobs.find(
        (j) =>
          j.job_type === 'continuity_reduce' &&
          j.volume_id === (selectedVolume?.id ?? -1),
      ) ?? null,
    [runningJobs, selectedVolume?.id],
  )
  const runningMap = submittingMap || activeMapJob !== null
  const runningReduce = submittingReduce || activeReduceJob !== null

  // Roster & Review Queue search, filters, drafts & row-level save indicators
  const [rosterSearch, setRosterSearch] = useState('')
  const [rosterFilter, setRosterFilter] = useState<RosterFilter>('all')
  const [reviewSearch, setReviewSearch] = useState('')
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('needs_review')
  const [resolvingProposalId, setResolvingProposalId] = useState<number | null>(
    null,
  )
  const [charPairDrafts, setCharPairDrafts] = useState<Record<number, string>>(
    {},
  )
  const [pairDrafts, setPairDrafts] = useState<Record<number, string>>({})
  const [noteDrafts, setNoteDrafts] = useState<Record<number, string>>({})
  const [rtasDrafts, setRtasDrafts] = useState<Record<number, string>>({})
  const [relSaveStatus, setRelSaveStatus] = useState<
    Record<number, 'saving' | 'saved'>
  >({})
  const relSavedTimersRef = useRef<Record<number, number>>({})
  const relRowSeqRef = useRef<Record<number, number>>({})
  const [expandedQuoteId, setExpandedQuoteId] = useState<number | null>(null)

  // Modals
  const [charModalOpen, setCharModalOpen] = useState(false)
  const [newCharForm, setNewCharForm] = useState({
    canonical_name: '',
    display_name: '',
    aliases: '',
    archetype: 'NORMAL',
    default_pair: 'Tôi-Cậu',
    rtas_baseline: 3.5,
    appearance: 'ACTUAL' as CharacterAppearance,
  })

  const [relModalOpen, setRelModalOpen] = useState(false)
  const [newRelForm, setNewRelForm] = useState({
    source_char_id: 0,
    target_char_id: 0,
    pair_pronoun: 'Tôi-Cậu',
    notes: '',
    evidence_quote: '',
    is_locked: false,
  })

  // Feedback
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [toastMsg, setToastMsg] = useState<string | null>(null)

  const notify = (msg: string) => {
    setToastMsg(msg)
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr))
    }, 4500)
  }

  const seriesId = selectedSeries?.id ?? null
  const volumeId = selectedVolume?.id ?? null
  const volumeNumber = selectedVolume?.volume_number ?? null

  const refreshStatusAndXml = useCallback(async () => {
    if (!volumeId) return
    try {
      const [st, xml] = await Promise.all([
        fetchContinuityStatus(volumeId),
        fetchContinuityXml(volumeId),
      ])
      setStatusInfo(st)
      setXmlContent(xml)
    } catch {
      // keep existing UI state quietly
    }
  }, [volumeId])

  const markRelSaved = useCallback((relId: number) => {
    setRelSaveStatus((prev) => ({ ...prev, [relId]: 'saved' }))
    if (relSavedTimersRef.current[relId]) {
      window.clearTimeout(relSavedTimersRef.current[relId])
    }
    relSavedTimersRef.current[relId] = window.setTimeout(() => {
      setRelSaveStatus((prev) => {
        if (prev[relId] !== 'saved') return prev
        const next = { ...prev }
        delete next[relId]
        return next
      })
      delete relSavedTimersRef.current[relId]
    }, 1500)
  }, [])

  useEffect(() => {
    const timers = relSavedTimersRef.current
    return () => {
      Object.values(timers).forEach((t) => window.clearTimeout(t))
    }
  }, [])

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current
    if (!seriesId || !volumeId) {
      setStatusInfo(null)
      setCharacters([])
      setRelationships([])
      setXmlContent('')
      setCharPairDrafts({})
      setPairDrafts({})
      setNoteDrafts({})
      setRtasDrafts({})
      return
    }
    setLoading(true)
    setErrorMsg(null)
    try {
      const [st, chars, rels, xml] = await Promise.all([
        fetchContinuityStatus(volumeId),
        fetchVolumeCharacters(volumeId),
        fetchRelationships(seriesId, {
          volumeNumber: volumeNumber ?? undefined,
        }),
        fetchContinuityXml(volumeId),
      ])
      if (seq !== loadSeqRef.current) return
      setStatusInfo(st)
      setCharacters(chars)
      setRelationships(rels)
      setXmlContent(xml)

      const nextCharPairs: Record<number, string> = {}
      chars.forEach((c) => {
        nextCharPairs[c.id] = c.default_pair
      })
      setCharPairDrafts(nextCharPairs)

      const nextPairs: Record<number, string> = {}
      const nextNotes: Record<number, string> = {}
      const nextRtas: Record<number, string> = {}
      rels.forEach((r) => {
        nextPairs[r.id] = r.pair_pronoun
        nextNotes[r.id] = r.notes
        nextRtas[r.id] = r.rtas_score.toFixed(1)
      })
      setPairDrafts(nextPairs)
      setNoteDrafts(nextNotes)
      setRtasDrafts(nextRtas)
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      setErrorMsg(extractErrorMessage(err))
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false)
      }
    }
  }, [seriesId, volumeId, volumeNumber])

  useEffect(() => {
    setStatusInfo(null)
    setCharacters([])
    setRelationships([])
    setXmlContent('')
    setCharPairDrafts({})
    setPairDrafts({})
    setNoteDrafts({})
    setRtasDrafts({})
    setRelSaveStatus({})
    setErrorMsg(null)
    void loadAll()
  }, [loadAll])

  const currentVolNum = selectedVolume?.volume_number ?? 1

  const filteredCharacters = useMemo(() => {
    const needle = normalizeSearchText(rosterSearch)
    return characters.filter((c) => {
      if (rosterFilter === 'new_in_vol' && (c.first_seen_vol || 1) !== currentVolNum) {
        return false
      }
      if (rosterFilter === 'previous_vols' && (c.first_seen_vol || 1) === currentVolNum) {
        return false
      }
      if (!needle) return true
      const archLabel = ARCHETYPE_LABELS[c.archetype] ?? ''
      const haystack = normalizeSearchText(
        [
          c.canonical_name,
          c.display_name,
          c.ai_display_name,
          c.aliases.join(' '),
          c.archetype,
          archLabel,
          charPairDrafts[c.id] ?? c.default_pair,
        ].join(' '),
      )
      return haystack.includes(needle)
    })
  }, [characters, rosterSearch, rosterFilter, currentVolNum, charPairDrafts])

  const filteredRelationships = useMemo(() => {
    const needle = normalizeSearchText(reviewSearch)
    return relationships.filter((rel) => {
      if (reviewFilter === 'needs_review' && !rel.needs_review) return false
      if (reviewFilter === 'proposals' && rel.proposed_vol == null) return false
      if (reviewFilter === 'missing_reverse' && !rel.is_missing_reverse) {
        return false
      }
      if (reviewFilter === 'locked' && !rel.is_locked) return false
      if (!needle) return true
      const haystack = normalizeSearchText(
        [
          rel.source_name,
          rel.target_name,
          pairDrafts[rel.id] ?? rel.pair_pronoun,
          noteDrafts[rel.id] ?? rel.notes,
          rel.evidence_quote,
          rel.proposed_pair,
          rel.proposed_reason,
        ].join(' '),
      )
      return haystack.includes(needle)
    })
  }, [relationships, reviewFilter, reviewSearch, pairDrafts, noteDrafts])

  // Auto-refresh continuity data when a background MAP or REDUCE job for this volume finishes
  useEffect(() => {
    if (!volumeId) return
    const finished = recentJobs.find(
      (j) =>
        (j.job_type === 'continuity_map' || j.job_type === 'continuity_reduce') &&
        j.volume_id === volumeId &&
        (j.finished_at ?? 0) >= mountedAtSecRef.current - 1 &&
        !handledJobIdsRef.current.has(j.job_id),
    )
    if (!finished) return
    handledJobIdsRef.current.add(finished.job_id)
    if (finished.status === 'failed') {
      setErrorMsg(finished.error || finished.message || 'Tiến trình phân tích bị lỗi.')
      void loadAll()
      return
    }
    if (finished.status === 'completed') {
      const res = (finished.result ?? {}) as Record<string, unknown>
      if (finished.job_type === 'continuity_map') {
        notify(
          `Phân tích từng chương hoàn tất: ${res.processed_chapters ?? 0} chương mới, dùng lại cache ${res.skipped_cached ?? 0} chương.`,
        )
      } else {
        notify(
          `Tổng hợp cả tập xong: ${res.actual_characters ?? 0} nhân vật xuất hiện, +${res.relationships_added ?? 0} cặp xưng hô mới, bảo toàn ${res.locked_preserved ?? 0} cặp đã khóa.`,
        )
      }
      void loadAll()
    }
  }, [recentJobs, volumeId, loadAll])

  // ---------- Pipeline Handlers ----------

  const handleRunMap = async (forceRerun = false) => {
    if (!selectedVolume || runningMap || runningReduce) return
    setSubmittingMap(true)
    setErrorMsg(null)
    try {
      await runMapPhaseApi(
        selectedVolume.id,
        forceRerun,
        modelOverride || null,
      )
      void onRefreshJobs?.()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSubmittingMap(false)
    }
  }

  const handleRunReduce = async () => {
    if (!selectedVolume || runningMap || runningReduce) return
    setSubmittingReduce(true)
    setErrorMsg(null)
    try {
      await runReducePhaseApi(
        selectedVolume.id,
        false,
        modelOverride || null,
      )
      void onRefreshJobs?.()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSubmittingReduce(false)
    }
  }

  // ---------- Character Handlers ----------

  const handleAddCharacter = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedSeries || !selectedVolume) return
    setErrorMsg(null)
    try {
      const aliasesArr = newCharForm.aliases
        .split(/[|,]/)
        .map((s) => s.trim())
        .filter(Boolean)
      await createCharacter(selectedSeries.id, {
        canonical_name: newCharForm.canonical_name,
        display_name: newCharForm.display_name,
        aliases: aliasesArr,
        archetype: newCharForm.archetype,
        default_pair: newCharForm.default_pair,
        rtas_baseline: newCharForm.rtas_baseline,
        volume_id: selectedVolume.id,
        appearance: newCharForm.appearance,
      })
      setCharModalOpen(false)
      setNewCharForm({
        canonical_name: '',
        display_name: '',
        aliases: '',
        archetype: 'NORMAL',
        default_pair: 'Tôi-Cậu',
        rtas_baseline: 3.5,
        appearance: 'ACTUAL',
      })
      notify('Đã thêm nhân vật mới.')
      await loadAll()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handlePatchCharacter = async (
    charId: number,
    patch: Parameters<typeof updateCharacter>[1],
  ) => {
    setErrorMsg(null)
    try {
      const payload =
        patch.display_name !== undefined && patch.sync_glossary === undefined
          ? { ...patch, sync_glossary: twoWaySync }
          : patch
      const res = await updateCharacter(charId, payload)
      setCharacters((prev) =>
        prev.map((c) =>
          c.id === charId
            ? {
                ...c,
                canonical_name: res.canonical_name,
                display_name: res.display_name,
                ai_display_name: res.ai_display_name,
                aliases: res.aliases,
                archetype: res.archetype,
                default_pair: res.default_pair,
                rtas_baseline: res.rtas_baseline,
              }
            : c,
        ),
      )
      setCharPairDrafts((prev) => ({ ...prev, [charId]: res.default_pair }))
      if (payload.display_name !== undefined) {
        // Also update displayed speaker/listener names in relationships locally
        setRelationships((prev) =>
          prev.map((r) => ({
            ...r,
            source_name:
              r.source_char_id === charId ? res.display_name : r.source_name,
            target_name:
              r.target_char_id === charId ? res.display_name : r.target_name,
          })),
        )
      }
      if (payload.sync_glossary && (res.synced_glossary_count ?? 0) > 0) {
        notify(`Đã cập nhật tên và đồng bộ sang Kho thuật ngữ.`)
      }
      void refreshStatusAndXml()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleRestoreAiName = async (c: CharacterWithState) => {
    const aiName = (c.ai_display_name || '').trim()
    if (!aiName || aiName === c.display_name) return
    await handlePatchCharacter(c.id, {
      display_name: aiName,
      sync_glossary: twoWaySync,
    })
    notify(`Đã khôi phục tên gốc AI “${aiName}” cho ${c.canonical_name}.`)
  }

  const handleSyncFromGlossary = async () => {
    if (!selectedSeries || syncingGlossary) return
    setSyncingGlossary(true)
    setErrorMsg(null)
    try {
      const res = await syncCharactersFromGlossary(selectedSeries.id)
      notify(
        res.updated > 0
          ? `Đã đồng bộ tên cho ${res.updated}/${res.total_characters} nhân vật từ Kho thuật ngữ (đã duyệt).`
          : 'Tất cả nhân vật đã khớp với Kho thuật ngữ hoặc chưa có mục Đã duyệt tương ứng.',
      )
      await loadAll()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSyncingGlossary(false)
    }
  }

  const handlePatchCharState = async (
    charId: number,
    patch: Parameters<typeof upsertVolumeCharacterState>[2],
  ) => {
    if (!selectedVolume) return
    setErrorMsg(null)
    try {
      await upsertVolumeCharacterState(selectedVolume.id, charId, patch)
      await loadAll()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleDeleteCharacter = async (c: CharacterWithState) => {
    if (
      !window.confirm(
        `Xóa nhân vật "${c.display_name}" và các quan hệ liên quan?`,
      )
    ) {
      return
    }
    setErrorMsg(null)
    try {
      await deleteCharacter(c.id)
      notify(`Đã xóa nhân vật "${c.display_name}".`)
      await loadAll()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  // ---------- Relationship / Review Queue Handlers ----------

  const syncUpdatedRelRow = useCallback((updated: RelationshipItem) => {
    setRelationships((prev) =>
      prev.map((r) => (r.id === updated.id ? updated : r)),
    )
    setPairDrafts((prev) => ({ ...prev, [updated.id]: updated.pair_pronoun }))
    setNoteDrafts((prev) => ({ ...prev, [updated.id]: updated.notes }))
    setRtasDrafts((prev) => ({
      ...prev,
      [updated.id]: updated.rtas_score.toFixed(1),
    }))
  }, [])

  const handleAutoSaveRel = async (
    rel: RelationshipItem,
    patch: { pair_pronoun?: string; notes?: string; rtas_score?: number },
  ) => {
    const cleanPatch: {
      pair_pronoun?: string
      notes?: string
      rtas_score?: number
    } = {}
    let hasDiff = false
    if (patch.pair_pronoun !== undefined) {
      const nextPair = patch.pair_pronoun.trim()
      if (nextPair !== (rel.pair_pronoun || '').trim()) {
        cleanPatch.pair_pronoun = nextPair
        hasDiff = true
      }
    }
    if (patch.notes !== undefined) {
      if (patch.notes !== (rel.notes || '')) {
        cleanPatch.notes = patch.notes
        hasDiff = true
      }
    }
    if (patch.rtas_score !== undefined) {
      if (Math.abs(patch.rtas_score - rel.rtas_score) >= 0.05) {
        cleanPatch.rtas_score = patch.rtas_score
        hasDiff = true
      }
    }
    if (!hasDiff) return

    const seq = (relRowSeqRef.current[rel.id] ?? 0) + 1
    relRowSeqRef.current[rel.id] = seq
    setErrorMsg(null)
    setRelSaveStatus((prev) => ({ ...prev, [rel.id]: 'saving' }))
    try {
      const updated = await updateRelationship(rel.id, cleanPatch)
      if (relRowSeqRef.current[rel.id] !== seq) return
      syncUpdatedRelRow(updated)
      markRelSaved(rel.id)
      void refreshStatusAndXml()
    } catch (err) {
      if (relRowSeqRef.current[rel.id] !== seq) return
      setRelSaveStatus((prev) => {
        const next = { ...prev }
        delete next[rel.id]
        return next
      })
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleApproveRel = async (rel: RelationshipItem, lockAfter: boolean) => {
    const pairVal = (pairDrafts[rel.id] ?? rel.pair_pronoun).trim()
    if (!pairVal) {
      setErrorMsg(
        `Hãy chọn hoặc nhập cặp xưng hô cho ${rel.source_name} → ${rel.target_name} trước khi duyệt.`,
      )
      return
    }
    const rawRtas = rtasDrafts[rel.id]
    const parsedRtas =
      rawRtas !== undefined && rawRtas.trim() !== ''
        ? Math.max(1.0, Math.min(5.0, Number(rawRtas)))
        : rel.rtas_score
    const seq = (relRowSeqRef.current[rel.id] ?? 0) + 1
    relRowSeqRef.current[rel.id] = seq
    setErrorMsg(null)
    setRelSaveStatus((prev) => ({ ...prev, [rel.id]: 'saving' }))
    try {
      if (
        Number.isFinite(parsedRtas) &&
        Math.abs(parsedRtas - rel.rtas_score) >= 0.05
      ) {
        await updateRelationship(rel.id, { rtas_score: parsedRtas })
      }
      const updated = await approveRelationship(rel.id, {
        pair_pronoun: pairVal,
        notes: noteDrafts[rel.id] ?? rel.notes,
        is_locked: lockAfter,
      })
      if (relRowSeqRef.current[rel.id] !== seq) return
      syncUpdatedRelRow(updated)
      markRelSaved(rel.id)
      notify(
        lockAfter
          ? `Đã duyệt & KHÓA cặp ${rel.source_name} → ${rel.target_name} (${pairVal}).`
          : `Đã duyệt cặp ${rel.source_name} → ${rel.target_name} (${pairVal}).`,
      )
      void refreshStatusAndXml()
    } catch (err) {
      if (relRowSeqRef.current[rel.id] !== seq) return
      setRelSaveStatus((prev) => {
        const next = { ...prev }
        delete next[rel.id]
        return next
      })
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleCommitRtas = async (rel: RelationshipItem, nextRaw: string) => {
    const num = Number(nextRaw)
    if (!Number.isFinite(num)) {
      setRtasDrafts((prev) => ({
        ...prev,
        [rel.id]: rel.rtas_score.toFixed(1),
      }))
      return
    }
    const clamped = Math.round(Math.max(1.0, Math.min(5.0, num)) * 10) / 10
    setRtasDrafts((prev) => ({ ...prev, [rel.id]: clamped.toFixed(1) }))
    await handleAutoSaveRel(rel, { rtas_score: clamped })
  }

  const handleToggleLock = async (rel: RelationshipItem) => {
    const seq = (relRowSeqRef.current[rel.id] ?? 0) + 1
    relRowSeqRef.current[rel.id] = seq
    setErrorMsg(null)
    setRelSaveStatus((prev) => ({ ...prev, [rel.id]: 'saving' }))
    try {
      const nextLock = !rel.is_locked
      const updated = await updateRelationship(rel.id, {
        pair_pronoun: (pairDrafts[rel.id] ?? rel.pair_pronoun).trim(),
        notes: noteDrafts[rel.id] ?? rel.notes,
        is_locked: nextLock,
        needs_review: nextLock ? false : rel.needs_review,
      })
      if (relRowSeqRef.current[rel.id] !== seq) return
      syncUpdatedRelRow(updated)
      markRelSaved(rel.id)
      notify(
        nextLock
          ? `Đã KHÓA cặp ${rel.source_name} → ${rel.target_name} (cố định cho các tập sau).`
          : `Đã mở khóa cặp ${rel.source_name} → ${rel.target_name}.`,
      )
      void refreshStatusAndXml()
    } catch (err) {
      if (relRowSeqRef.current[rel.id] !== seq) return
      setRelSaveStatus((prev) => {
        const next = { ...prev }
        delete next[rel.id]
        return next
      })
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleAddRelationship = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedSeries || !selectedVolume) return
    if (!newRelForm.source_char_id || !newRelForm.target_char_id) {
      setErrorMsg('Hãy chọn đủ nhân vật nói và nhân vật nghe.')
      return
    }
    setErrorMsg(null)
    try {
      const created = await createRelationship(selectedSeries.id, {
        source_char_id: newRelForm.source_char_id,
        target_char_id: newRelForm.target_char_id,
        valid_from_vol: selectedVolume.volume_number,
        pair_pronoun: newRelForm.pair_pronoun,
        notes: newRelForm.notes,
        evidence_quote: newRelForm.evidence_quote,
        needs_review: !newRelForm.is_locked,
        is_locked: newRelForm.is_locked,
        last_updated_vol: selectedVolume.volume_number,
      })
      setRelationships((prev) => {
        const exists = prev.some((r) => r.id === created.id)
        return exists
          ? prev.map((r) => (r.id === created.id ? created : r))
          : [created, ...prev]
      })
      syncUpdatedRelRow(created)
      setRelModalOpen(false)
      notify('Đã tạo cặp xưng hô mới.')
      void refreshStatusAndXml()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleResolveProposal = async (
    rel: RelationshipItem,
    action: 'apply_from_vol' | 'update_all' | 'keep_old',
  ) => {
    setResolvingProposalId(rel.id)
    setErrorMsg(null)
    try {
      const targetVol = rel.proposed_vol ?? selectedVolume?.volume_number ?? 1
      await resolveRelationshipProposal(rel.id, {
        action,
        pair_pronoun:
          action === 'keep_old'
            ? undefined
            : (rel.proposed_pair || pairDrafts[rel.id] || rel.pair_pronoun).trim(),
        rtas_score:
          action === 'keep_old'
            ? undefined
            : (rel.proposed_rtas ?? rel.rtas_score),
        notes:
          action === 'keep_old'
            ? undefined
            : (rel.proposed_reason || rel.notes).trim(),
        is_locked: action !== 'keep_old',
      })
      if (action === 'apply_from_vol') {
        notify(
          `Đã tạo mốc mới từ Tập ${targetVol} cho ${rel.source_name} → ${rel.target_name} (giữ nguyên các tập trước).`,
        )
      } else if (action === 'update_all') {
        notify(
          `Đã cập nhật ${rel.source_name} → ${rel.target_name} từ Tập ${rel.valid_from_vol} trở đi.`,
        )
      } else {
        notify(
          `Đã giữ nguyên thiết lập cũ cho ${rel.source_name} → ${rel.target_name}.`,
        )
      }
      await loadAll()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setResolvingProposalId(null)
    }
  }

  const handleDeleteRel = async (rel: RelationshipItem) => {
    if (
      !window.confirm(
        `Xóa cặp xưng hô ${rel.source_name} → ${rel.target_name}?`,
      )
    ) {
      return
    }
    setErrorMsg(null)
    try {
      await deleteRelationship(rel.id)
      setRelationships((prev) => prev.filter((r) => r.id !== rel.id))
      setPairDrafts((prev) => {
        const next = { ...prev }
        delete next[rel.id]
        return next
      })
      setNoteDrafts((prev) => {
        const next = { ...prev }
        delete next[rel.id]
        return next
      })
      setRtasDrafts((prev) => {
        const next = { ...prev }
        delete next[rel.id]
        return next
      })
      notify('Đã xóa cặp quan hệ.')
      void refreshStatusAndXml()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleCopyXml = async () => {
    try {
      await navigator.clipboard.writeText(xmlContent)
      notify('Đã sao chép XML Continuity Pack vào clipboard.')
    } catch {
      setErrorMsg('Không thể sao chép tự động, vui lòng bôi đen để copy.')
    }
  }

  if (!selectedSeries || !selectedVolume) {
    return (
      <div className="max-w-3xl mx-auto py-12 px-6">
        <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center space-y-3">
          <Users className="w-8 h-8 mx-auto text-indigo-500" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
            Chọn bộ truyện và tập để quản lý Nhân vật và Xưng hô
          </h2>
          <p className="text-sm text-slate-500 dark:text-zinc-400">
            Hãy tạo bộ truyện và ít nhất một tập ở mục Quản lý truyện trước khi
            phân tích nhân vật và chốt xưng hô.
          </p>
          <button
            type="button"
            onClick={onBackToDashboard}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
          >
            Đi tới Quản lý truyện
          </button>
        </div>
      </div>
    )
  }

  const reviewCount = relationships.filter((r) => r.needs_review).length
  const proposalCount = relationships.filter(
    (r) => r.proposed_vol !== null && r.proposed_vol !== undefined,
  ).length
  const missingReverseCount = relationships.filter(
    (r) => r.is_missing_reverse,
  ).length
  const lockedCount = relationships.filter((r) => r.is_locked).length

  const totalChapters = statusInfo?.total_chapters ?? 0
  const summarizedChapters = statusInfo?.summarized_chapters ?? 0
  const remainingChapters = Math.max(0, totalChapters - summarizedChapters)
  const canResumeMap = summarizedChapters > 0 && remainingChapters > 0

  const newInVolCount = characters.filter(
    (c) => (c.first_seen_vol || 1) === currentVolNum,
  ).length
  const prevVolsCount = characters.length - newInVolCount

  const handleConfirmRerunMap = () => {
    if (
      summarizedChapters > 0 &&
      !window.confirm(
        `Đã có ${summarizedChapters}/${totalChapters} chương được phân tích. Bạn có chắc muốn phân tích lại từ đầu tất cả các chương không?`,
      )
    ) {
      return
    }
    void handleRunMap(true)
  }

  return (
    <div className="max-w-[1600px] mx-auto p-5 space-y-4">
      {/* Header & Pipeline Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">
            Nhân vật và Xưng hô
          </h2>
          <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs font-medium text-slate-600 dark:text-zinc-300">
            {formatVolumeLabel(selectedVolume)}
          </span>
          {statusInfo && (
            <span className="px-2.5 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-xs font-semibold">
              Đã phân tích: {statusInfo.summarized_chapters}/{statusInfo.total_chapters}{' '}
              chương
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <TaskModelSelector
            taskKey="continuity_map"
            value={modelOverride}
            onChange={setModelOverride}
          />
          <button
            type="button"
            disabled={runningMap || runningReduce || totalChapters === 0}
            onClick={() => void handleRunMap(false)}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold disabled:opacity-45 cursor-pointer ${
              canResumeMap && !runningMap
                ? 'bg-amber-600 hover:bg-amber-700 text-white'
                : 'bg-slate-900 hover:bg-slate-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 dark:text-zinc-900 text-white'
            }`}
          >
            <Play className="w-3.5 h-3.5" />
            {activeMapJob
              ? activeMapJob.progress_total > 0
                ? `Đang phân tích ${activeMapJob.progress_current}/${activeMapJob.progress_total}...`
                : 'Đang phân tích từng chương...'
              : runningMap
                ? 'Đang khởi chạy...'
                : canResumeMap
                  ? `Tiếp tục phân tích (${remainingChapters} chương còn lại)`
                  : 'Phân tích từng chương'}
          </button>

          {canResumeMap && !runningMap && (
            <button
              type="button"
              disabled={runningReduce || totalChapters === 0}
              onClick={handleConfirmRerunMap}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-45 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5 text-amber-500" />
              Phân tích lại từ đầu
            </button>
          )}

          <button
            type="button"
            disabled={
              runningReduce ||
              runningMap ||
              (statusInfo?.summarized_chapters ?? 0) === 0
            }
            onClick={() => void handleRunReduce()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-45 cursor-pointer"
          >
            <GitMerge className="w-3.5 h-3.5" />
            {activeReduceJob
              ? activeReduceJob.message || 'Đang tổng hợp cả tập...'
              : runningReduce
                ? 'Đang khởi chạy...'
                : 'Tổng hợp cả tập'}
          </button>

          <ActionMenu
            label="Tiện ích"
            icon={<MoreHorizontal className="w-3.5 h-3.5" />}
            items={[
              {
                label: loading ? 'Đang làm mới...' : 'Làm mới dữ liệu',
                icon: (
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
                  />
                ),
                onClick: () => void loadAll(),
              },
              {
                label: 'Phân tích lại toàn bộ chương',
                icon: <RotateCcw className="w-3.5 h-3.5 text-amber-500" />,
                disabled: runningMap || totalChapters === 0,
                onClick: handleConfirmRerunMap,
              },
              {
                label: 'Sao chép tệp ngữ cảnh XML',
                icon: <Copy className="w-3.5 h-3.5 text-indigo-500" />,
                disabled: !xmlContent,
                dividerBefore: true,
                onClick: () => void handleCopyXml(),
              },
              {
                label: `Tải vol${selectedVolume.volume_number}_continuity_pack.xml`,
                icon: <Download className="w-3.5 h-3.5 text-emerald-600" />,
                href: getContinuityXmlDownloadUrl(selectedVolume.id),
              },
            ]}
          />
        </div>
      </div>

      {/* Feedback */}
      {errorMsg && (
        <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-sm">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="p-1 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {toastMsg && (
        <div className="px-4 py-3 rounded-xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-sm font-medium">
          {toastMsg}
        </div>
      )}

      {/* 3 Sub-Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-zinc-800 pb-3">
        <button
          type="button"
          onClick={() => setSubTab('roster')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
            subTab === 'roster'
              ? 'bg-indigo-600 text-white shadow-xs'
              : 'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
          }`}
        >
          <Users className="w-4 h-4" />
          Danh sách nhân vật
          <span
            className={`text-[11px] px-1.5 py-0.5 rounded-full ${
              subTab === 'roster'
                ? 'bg-white/20 text-white'
                : 'bg-slate-100 dark:bg-zinc-800 text-slate-500'
            }`}
          >
            {characters.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setSubTab('review')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
            subTab === 'review'
              ? 'bg-indigo-600 text-white shadow-xs'
              : 'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
          }`}
        >
          <MessageSquareQuote className="w-4 h-4" />
          Hàng đợi duyệt Xưng hô
          {reviewCount > 0 && (
            <span
              className={`text-[11px] font-bold px-1.5 py-0.5 rounded-full ${
                subTab === 'review'
                  ? 'bg-amber-400 text-slate-900'
                  : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
              }`}
            >
              {reviewCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setSubTab('xml')}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
            subTab === 'xml'
              ? 'bg-indigo-600 text-white shadow-xs'
              : 'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
          }`}
        >
          <Code2 className="w-4 h-4" />
          Hồ sơ ngữ cảnh XML
        </button>
      </div>

      {/* SUB-TAB 1: ROSTER & SUB-ARC */}
      {subTab === 'roster' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(
                  [
                    { id: 'all', label: `Tất cả (${characters.length})` },
                    {
                      id: 'new_in_vol',
                      label: `Mới ở Tập ${currentVolNum} (${newInVolCount})`,
                    },
                    {
                      id: 'previous_vols',
                      label: `Từ tập trước (${prevVolsCount})`,
                    },
                  ] as Array<{ id: RosterFilter; label: string }>
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setRosterFilter(pill.id)}
                    className={`px-2.5 py-1.5 rounded-lg font-medium transition-colors cursor-pointer ${
                      rosterFilter === pill.id
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
              <div className="relative flex-1 min-w-[200px] max-w-sm">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  aria-label="Tìm kiếm nhân vật"
                  value={rosterSearch}
                  onChange={(e) => setRosterSearch(e.target.value)}
                  placeholder="Tìm tên gốc, hiển thị, biệt danh, tính cách..."
                  className="w-full pl-8 pr-8 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-800 dark:text-zinc-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/35"
                />
                {rosterSearch && (
                  <button
                    type="button"
                    aria-label="Xóa tìm kiếm nhân vật"
                    onClick={() => setRosterSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 !min-h-0 p-0.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              {rosterSearch.trim() && (
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 whitespace-nowrap">
                  Khớp {filteredCharacters.length}/{characters.length}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-slate-700 dark:text-zinc-200 cursor-pointer select-none"
                title="Khi sửa tên hiển thị nhân vật hoặc bản dịch Việt bên Kho thuật ngữ, tự cập nhật lẫn nhau"
              >
                <input
                  type="checkbox"
                  checked={twoWaySync}
                  onChange={(e) => setTwoWaySync(e.target.checked)}
                  className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                />
                <span>Đồng bộ 2 chiều với Kho thuật ngữ</span>
              </label>

              <button
                type="button"
                disabled={syncingGlossary || characters.length === 0}
                onClick={() => void handleSyncFromGlossary()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-45 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 text-indigo-500 ${syncingGlossary ? 'animate-spin' : ''}`}
                />
                {syncingGlossary
                  ? 'Đang đồng bộ...'
                  : 'Lấy tên từ Kho thuật ngữ'}
              </button>

              <button
                type="button"
                onClick={() => setCharModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                Thêm nhân vật
              </button>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
            <div className="overflow-x-auto max-h-[64vh] overflow-y-auto [scrollbar-gutter:stable]">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-zinc-950 text-slate-600 dark:text-zinc-400 uppercase text-[11px] border-b border-slate-200 dark:border-zinc-800">
                  <tr>
                    <th className="w-10 min-w-[40px] px-2 py-2 text-center font-semibold">
                      #
                    </th>
                    <th className="px-2.5 py-2 font-semibold min-w-[185px]">
                      Tên hiển thị / Gốc
                    </th>
                    <th className="px-2 py-2 font-semibold whitespace-nowrap">
                      Xuất hiện
                    </th>
                    <th className="px-2 py-2 font-semibold min-w-[130px]">
                      Biệt danh
                    </th>
                    <th className="px-2 py-2 font-semibold min-w-[160px]">
                      Tính cách
                    </th>
                    <th className="px-2 py-2 font-semibold min-w-[128px] whitespace-nowrap">
                      Xưng hô
                    </th>
                    <th
                      className="px-1.5 py-2 font-semibold text-center w-12 whitespace-nowrap"
                      title="Điểm RTAS nền của nhân vật"
                    >
                      RTAS
                    </th>
                    <th className="px-2 py-2 font-semibold min-w-[270px]">
                      Diễn biến · Trạng thái · Ghi chú
                    </th>
                    <th className="w-9 px-1.5 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                  {filteredCharacters.length === 0 ? (
                    <tr>
                      <td
                        colSpan={9}
                        className="p-10 text-center text-sm text-slate-400"
                      >
                        {characters.length === 0
                          ? 'Chưa có nhân vật nào. Hãy chạy Phân tích từng chương → Tổng hợp cả tập hoặc bấm “Thêm nhân vật”.'
                          : `Không tìm thấy nhân vật nào khớp “${rosterSearch.trim()}”.`}
                      </td>
                    </tr>
                  ) : (
                    (() => {
                      const newGroup = filteredCharacters.filter(
                        (c) => (c.first_seen_vol || 1) === currentVolNum,
                      )
                      const prevGroup = filteredCharacters.filter(
                        (c) => (c.first_seen_vol || 1) !== currentVolNum,
                      )
                      const showSectionHeaders =
                        rosterFilter === 'all' &&
                        newGroup.length > 0 &&
                        prevGroup.length > 0
                      const sections: Array<{
                        key: string
                        label: string | null
                        isNewGroup: boolean
                        items: CharacterWithState[]
                      }> = showSectionHeaders
                        ? [
                            {
                              key: 'new',
                              label: `Nhân vật mới trong Tập ${currentVolNum} (${newGroup.length})`,
                              isNewGroup: true,
                              items: newGroup,
                            },
                            {
                              key: 'prev',
                              label: `Nhân vật từ các tập trước (${prevGroup.length})`,
                              isNewGroup: false,
                              items: prevGroup,
                            },
                          ]
                        : [
                            {
                              key: 'flat',
                              label: null,
                              isNewGroup: rosterFilter === 'new_in_vol',
                              items: filteredCharacters,
                            },
                          ]

                      let runningIdx = 0
                      return sections.flatMap((sec) => {
                        const rows: React.ReactNode[] = []
                        if (sec.label) {
                          rows.push(
                            <tr
                              key={`section-${sec.key}`}
                              className={
                                sec.isNewGroup
                                  ? 'bg-emerald-50/70 dark:bg-emerald-500/10'
                                  : 'bg-slate-100/80 dark:bg-zinc-900/90'
                              }
                            >
                              <td
                                colSpan={9}
                                className={`px-3 py-1.5 text-[11px] font-bold tracking-wide uppercase ${
                                  sec.isNewGroup
                                    ? 'text-emerald-700 dark:text-emerald-300'
                                    : 'text-slate-600 dark:text-zinc-400'
                                }`}
                              >
                                {sec.label}
                              </td>
                            </tr>,
                          )
                        }
                        sec.items.forEach((c) => {
                          const idx = runningIdx++
                          const isNewInVol =
                            (c.first_seen_vol || 1) === currentVolNum
                          const aiName = (c.ai_display_name || '').trim()
                          const canRestoreAi =
                            Boolean(aiName) && aiName !== c.display_name.trim()
                          const archetypeOptions: string[] = (
                            CHARACTER_ARCHETYPES as readonly string[]
                          ).includes(c.archetype)
                            ? [...CHARACTER_ARCHETYPES]
                            : [c.archetype, ...CHARACTER_ARCHETYPES]

                          rows.push(
                            <tr
                              key={c.id}
                              className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40 align-middle"
                            >
                              <td className="px-2 py-1.5 text-center font-mono text-[11px] font-semibold text-slate-400 dark:text-zinc-500">
                                #{idx + 1}
                              </td>

                              <td className="px-2.5 py-1.5 min-w-[185px]">
                                <div className="flex items-center gap-1 min-w-0">
                                  <div className="min-w-0 flex-1 font-semibold text-slate-900 dark:text-zinc-100">
                                    <EditableInlineText
                                      value={c.display_name}
                                      placeholder="Tên hiển thị..."
                                      className="px-1.5 py-0.5 font-semibold"
                                      onSave={(val) => {
                                        const trimmed = val.trim()
                                        if (trimmed && trimmed !== c.display_name) {
                                          void handlePatchCharacter(c.id, {
                                            display_name: trimmed,
                                          })
                                        }
                                      }}
                                    />
                                  </div>
                                  {isNewInVol ? (
                                    <span
                                      className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                                      title={`Xuất hiện lần đầu ở Tập ${currentVolNum}`}
                                    >
                                      Mới
                                    </span>
                                  ) : (
                                    <span
                                      className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400"
                                      title={`Xuất hiện lần đầu ở Tập ${c.first_seen_vol || 1}`}
                                    >
                                      Tập {c.first_seen_vol || 1}
                                    </span>
                                  )}
                                  <span
                                    className="shrink-0 max-w-[96px] truncate text-[10px] text-slate-400 dark:text-zinc-500 px-1.5 py-0.5 rounded bg-slate-100/80 dark:bg-zinc-800/80"
                                    title={`Tên gốc: ${c.canonical_name}`}
                                  >
                                    {c.canonical_name}
                                  </span>
                                  {canRestoreAi && (
                                    <button
                                      type="button"
                                      title={`Khôi phục tên AI: “${aiName}”`}
                                      aria-label={`Khôi phục tên AI cho ${c.canonical_name}`}
                                      onClick={() => void handleRestoreAiName(c)}
                                      className="!min-h-0 p-1 rounded-md text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-500/15 shrink-0 cursor-pointer"
                                    >
                                      <RotateCcw className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              </td>

                              <td className="px-2 py-1.5 whitespace-nowrap">
                                <select
                                  value={c.appearance}
                                  onChange={(e) =>
                                    void handlePatchCharState(c.id, {
                                      appearance: e.target
                                        .value as CharacterAppearance,
                                    })
                                  }
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border-0 cursor-pointer ${
                                    c.appearance === 'ACTUAL'
                                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                                      : 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400'
                                  }`}
                                >
                                  <option value="ACTUAL">ACTUAL</option>
                                  <option value="MENTIONED">MENTIONED</option>
                                </select>
                              </td>

                              <td className="px-2 py-1.5 min-w-[130px] max-w-[175px]">
                                <EditableInlineText
                                  value={c.aliases.join(' | ')}
                                  placeholder="Bí danh..."
                                  className="px-1.5 py-0.5"
                                  onSave={(val) =>
                                    void handlePatchCharacter(c.id, {
                                      aliases: val
                                        .split(/[|,]/)
                                        .map((x) => x.trim())
                                        .filter(Boolean),
                                    })
                                  }
                                />
                              </td>

                              <td className="px-2 py-1.5 min-w-[160px]">
                                <select
                                  value={c.archetype}
                                  onChange={(e) =>
                                    void handlePatchCharacter(c.id, {
                                      archetype: e.target.value,
                                    })
                                  }
                                  className="w-full max-w-[190px] px-2 py-1 rounded-md border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs"
                                >
                                  {archetypeOptions.map((arch) => (
                                    <option key={arch} value={arch}>
                                      {ARCHETYPE_LABELS[arch] ?? arch}
                                    </option>
                                  ))}
                                </select>
                              </td>

                              <td className="px-2 py-1.5 min-w-[128px] w-36">
                                <PronounCombobox
                                  value={charPairDrafts[c.id] ?? c.default_pair}
                                  placeholder="Tôi-Cậu"
                                  ariaLabel={`Xưng hô mặc định của ${c.display_name}`}
                                  onChange={(val) =>
                                    setCharPairDrafts((prev) => ({
                                      ...prev,
                                      [c.id]: val,
                                    }))
                                  }
                                  onCommit={(val) => {
                                    const trimmed = val.trim()
                                    if (trimmed && trimmed !== c.default_pair) {
                                      void handlePatchCharacter(c.id, {
                                        default_pair: trimmed,
                                      })
                                    } else {
                                      setCharPairDrafts((prev) => ({
                                        ...prev,
                                        [c.id]: c.default_pair,
                                      }))
                                    }
                                  }}
                                  inputClassName="px-2 py-0.5 text-xs font-medium"
                                />
                              </td>

                              <td className="px-1.5 py-1.5 text-center font-mono text-[11px] font-semibold text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                                {c.rtas_baseline.toFixed(1)}
                              </td>

                              <td className="px-2 py-1.5 min-w-[270px]">
                                <div className="grid grid-cols-3 gap-1">
                                  <EditableInlineText
                                    value={c.subarc}
                                    placeholder="Nhánh..."
                                    className="px-1.5 py-0.5"
                                    onSave={(val) =>
                                      void handlePatchCharState(c.id, {
                                        subarc: val,
                                      })
                                    }
                                  />
                                  <EditableInlineText
                                    value={c.current_state}
                                    placeholder="Trạng thái..."
                                    className="px-1.5 py-0.5"
                                    onSave={(val) =>
                                      void handlePatchCharState(c.id, {
                                        current_state: val,
                                      })
                                    }
                                  />
                                  <EditableInlineText
                                    value={c.state_notes}
                                    placeholder="Ghi chú tập..."
                                    className="px-1.5 py-0.5"
                                    onSave={(val) =>
                                      void handlePatchCharState(c.id, { notes: val })
                                    }
                                  />
                                </div>
                              </td>

                              <td className="px-1.5 py-1.5 text-center">
                                <button
                                  type="button"
                                  title="Xóa nhân vật"
                                  onClick={() => void handleDeleteCharacter(c)}
                                  className="!min-h-0 p-1 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>,
                          )
                        })
                        return rows
                      })
                    })()
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SUB-TAB 2: PRONOUN REVIEW QUEUE */}
      {subTab === 'review' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(
                  [
                    { id: 'needs_review', label: `Chờ duyệt (${reviewCount})` },
                    {
                      id: 'proposals',
                      label: `Biến động quan hệ (${proposalCount})`,
                    },
                    {
                      id: 'missing_reverse',
                      label: `Thiếu chiều ngược (${missingReverseCount})`,
                    },
                    { id: 'locked', label: `Đã khóa (${lockedCount})` },
                    { id: 'all', label: `Tất cả (${relationships.length})` },
                  ] as Array<{ id: ReviewFilter; label: string }>
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setReviewFilter(pill.id)}
                    className={`px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer ${
                      reviewFilter === pill.id
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>

              <div className="relative flex-1 min-w-[200px] max-w-xs">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  aria-label="Tìm kiếm cặp xưng hô"
                  value={reviewSearch}
                  onChange={(e) => setReviewSearch(e.target.value)}
                  placeholder="Tìm nhân vật, xưng hô, ghi chú..."
                  className="w-full pl-8 pr-8 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-800 dark:text-zinc-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/35"
                />
                {reviewSearch && (
                  <button
                    type="button"
                    aria-label="Xóa tìm kiếm xưng hô"
                    onClick={() => setReviewSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 !min-h-0 p-0.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              {reviewSearch.trim() && (
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 whitespace-nowrap">
                  Khớp {filteredRelationships.length}
                </span>
              )}
            </div>

            <button
              type="button"
              disabled={characters.length < 2}
              onClick={() => {
                setNewRelForm({
                  source_char_id: characters[0]?.id ?? 0,
                  target_char_id: characters[1]?.id ?? 0,
                  pair_pronoun: 'Tôi-Cậu',
                  notes: '',
                  evidence_quote: '',
                  is_locked: false,
                })
                setRelModalOpen(true)
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-45 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              Thêm cặp xưng hô
            </button>
          </div>

          {filteredRelationships.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-10 text-center text-sm text-slate-500 dark:text-zinc-400">
              {relationships.length === 0
                ? 'Chưa có cặp quan hệ nào. Hãy chạy Phân tích từng chương và Tổng hợp cả tập hoặc thêm thủ công.'
                : reviewSearch.trim()
                  ? `Không có cặp quan hệ nào khớp “${reviewSearch.trim()}” trong bộ lọc hiện tại.`
                  : 'Không có cặp quan hệ nào khớp bộ lọc hiện tại.'}
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
              <div className="overflow-x-auto max-h-[64vh] overflow-y-auto [scrollbar-gutter:stable]">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-zinc-950 text-slate-600 dark:text-zinc-400 uppercase text-[11px] border-b border-slate-200 dark:border-zinc-800">
                    <tr>
                      <th className="w-11 min-w-[44px] px-2 py-2.5 text-center font-semibold">
                        #
                      </th>
                      <th className="px-2.5 py-2.5 font-semibold min-w-[195px]">
                        Người nói → Người nghe
                      </th>
                      <th className="px-2.5 py-2.5 font-semibold min-w-[155px] w-44 whitespace-nowrap">
                        Xưng hô
                      </th>
                      <th className="px-2 py-2.5 font-semibold text-center min-w-[82px] w-20 whitespace-nowrap">
                        Điểm (1–5)
                      </th>
                      <th className="px-2.5 py-2.5 font-semibold min-w-[200px]">
                        Ghi chú & Trích thoại
                      </th>
                      <th className="min-w-[112px] w-28 px-2.5 py-2.5 text-right font-semibold whitespace-nowrap">
                        Thao tác
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
                    {filteredRelationships.map((rel, idx) => {
                      const currentPair = pairDrafts[rel.id] ?? rel.pair_pronoun
                      const currentNotes = noteDrafts[rel.id] ?? rel.notes
                      const currentRtasStr =
                        rtasDrafts[rel.id] ?? rel.rtas_score.toFixed(1)
                      const numericRtas = Number(currentRtasStr)
                      const scoreVal = Number.isFinite(numericRtas)
                        ? numericRtas
                        : rel.rtas_score
                      const scoreColorCls =
                        scoreVal <= 1.5
                          ? 'text-rose-700 bg-rose-50 border-rose-200 dark:text-rose-300 dark:bg-rose-500/15 dark:border-rose-500/30'
                          : scoreVal <= 2.5
                            ? 'text-amber-700 bg-amber-50 border-amber-200 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-500/30'
                            : scoreVal < 3.5
                              ? 'text-slate-700 bg-slate-50 border-slate-200 dark:text-zinc-300 dark:bg-zinc-800 dark:border-zinc-700'
                              : scoreVal <= 4.2
                                ? 'text-sky-700 bg-sky-50 border-sky-200 dark:text-sky-300 dark:bg-sky-500/15 dark:border-sky-500/30'
                                : 'text-emerald-700 bg-emerald-50 border-emerald-200 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-500/30'
                      const isQuoteExpanded = expandedQuoteId === rel.id
                      const rowSaveState = relSaveStatus[rel.id]

                      return (
                        <tr
                          key={rel.id}
                          className={`align-top transition-colors ${
                            rel.is_missing_reverse && rel.needs_review
                              ? 'bg-rose-50/45 dark:bg-rose-500/5 hover:bg-rose-50/75 dark:hover:bg-rose-500/10'
                              : rel.needs_review
                                ? 'bg-amber-50/35 dark:bg-amber-500/5 hover:bg-amber-50/65 dark:hover:bg-amber-500/10'
                                : 'hover:bg-slate-50/75 dark:hover:bg-zinc-800/40'
                          }`}
                        >
                          <td className="px-2.5 py-2.5 text-center font-mono text-[11px] font-semibold text-slate-400 dark:text-zinc-500">
                            #{idx + 1}
                          </td>

                          <td className="px-3 py-2">
                            <div className="flex flex-wrap items-center gap-1 font-semibold text-slate-900 dark:text-zinc-100">
                              <span className="truncate max-w-[115px]" title={rel.source_name}>
                                {rel.source_name}
                              </span>
                              <ArrowRight className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                              <span className="truncate max-w-[115px]" title={rel.target_name}>
                                {rel.target_name}
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              {rel.proposed_vol != null && (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300">
                                  <Sparkles className="w-2.5 h-2.5" />
                                  Biến động Tập {rel.proposed_vol}
                                </span>
                              )}
                              {rel.is_missing_reverse && (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300">
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  Thiếu chiều ngược
                                </span>
                              )}
                              {rel.is_locked && (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
                                  <Lock className="w-2.5 h-2.5" />
                                  Đã khóa
                                </span>
                              )}
                              {rel.needs_review &&
                                !rel.is_missing_reverse &&
                                rel.proposed_vol == null && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                                    Chờ duyệt
                                  </span>
                                )}
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] font-medium text-slate-500 dark:text-zinc-400">
                                Từ Tập {rel.valid_from_vol || 1}
                              </span>
                              {rowSaveState === 'saving' && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-400">
                                  <Loader2 className="w-2.5 h-2.5 animate-spin" />
                                  Đang lưu...
                                </span>
                              )}
                              {rowSaveState === 'saved' && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                                  <Check className="w-2.5 h-2.5" />
                                  Đã lưu
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="px-2.5 py-2">
                            <PronounCombobox
                              value={currentPair}
                              placeholder="Chọn hoặc gõ..."
                              ariaLabel={`Xưng hô ${rel.source_name} tới ${rel.target_name}`}
                              onChange={(val) =>
                                setPairDrafts((prev) => ({
                                  ...prev,
                                  [rel.id]: val,
                                }))
                              }
                              onCommit={(val) =>
                                void handleAutoSaveRel(rel, {
                                  pair_pronoun: val,
                                })
                              }
                              inputClassName="px-2.5 py-1.5 text-xs font-semibold"
                            />
                          </td>

                          <td className="px-2 py-2 text-center">
                            <input
                              type="number"
                              step={0.1}
                              min={1.0}
                              max={5.0}
                              aria-label={`Điểm gắn kết ${rel.source_name} tới ${rel.target_name}`}
                              value={currentRtasStr}
                              onChange={(e) =>
                                setRtasDrafts((prev) => ({
                                  ...prev,
                                  [rel.id]: e.target.value,
                                }))
                              }
                              onBlur={(e) =>
                                void handleCommitRtas(rel, e.target.value)
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.currentTarget.blur()
                                }
                              }}
                              className={`w-16 px-1.5 py-1 text-center font-mono font-bold text-xs rounded-lg border ${scoreColorCls}`}
                            />
                          </td>

                          <td className="px-2.5 py-2 space-y-1">
                            <input
                              type="text"
                              aria-label={`Ghi chú ${rel.source_name} tới ${rel.target_name}`}
                              value={currentNotes}
                              onChange={(e) =>
                                setNoteDrafts((prev) => ({
                                  ...prev,
                                  [rel.id]: e.target.value,
                                }))
                              }
                              onBlur={() =>
                                void handleAutoSaveRel(rel, {
                                  notes: currentNotes,
                                })
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.currentTarget.blur()
                                }
                              }}
                              placeholder="Ghi chú quan hệ / sắc thái..."
                              className="w-full px-2 py-1 text-xs rounded-lg border border-transparent hover:border-slate-200 dark:hover:border-zinc-700 focus:border-indigo-400 bg-transparent focus:bg-white dark:focus:bg-zinc-950 focus:outline-none"
                            />
                            {rel.evidence_quote && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedQuoteId((curr) =>
                                    curr === rel.id ? null : rel.id,
                                  )
                                }
                                title={rel.evidence_quote}
                                className="w-full text-left px-2 py-1 rounded-md bg-slate-100/80 dark:bg-zinc-800/70 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 text-[11px] text-slate-600 dark:text-zinc-300 italic cursor-pointer transition-colors"
                              >
                                <span
                                  className={
                                    isQuoteExpanded
                                      ? 'whitespace-pre-wrap break-words block'
                                      : 'block truncate max-w-[360px]'
                                  }
                                >
                                  “{rel.evidence_quote}”
                                </span>
                              </button>
                            )}
                            {rel.proposed_vol != null && (
                              <div className="mt-1.5 p-2 rounded-xl border border-violet-200 dark:border-violet-500/35 bg-violet-50/75 dark:bg-violet-500/10 space-y-1.5">
                                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                  <span className="font-semibold text-violet-700 dark:text-violet-300">
                                    Cũ (Từ Tập {rel.valid_from_vol || 1}):
                                  </span>
                                  <span className="font-mono font-semibold text-slate-700 dark:text-zinc-200">
                                    {rel.pair_pronoun || '—'} (
                                    {rel.rtas_score.toFixed(1)})
                                  </span>
                                  <ArrowRight className="w-3 h-3 text-violet-500 shrink-0" />
                                  <span className="font-semibold text-violet-800 dark:text-violet-200">
                                    Đề xuất Tập {rel.proposed_vol}:
                                  </span>
                                  <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                                    {rel.proposed_pair || rel.pair_pronoun || '—'}{' '}
                                    (
                                    {(
                                      rel.proposed_rtas ?? rel.rtas_score
                                    ).toFixed(1)}
                                    )
                                  </span>
                                </div>
                                {rel.proposed_reason && (
                                  <p className="text-[11px] text-slate-600 dark:text-zinc-300 leading-snug">
                                    {rel.proposed_reason}
                                  </p>
                                )}
                                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                  <button
                                    type="button"
                                    disabled={resolvingProposalId === rel.id}
                                    onClick={() =>
                                      void handleResolveProposal(
                                        rel,
                                        'apply_from_vol',
                                      )
                                    }
                                    className="!min-h-0 px-2 py-1 rounded-lg text-[11px] font-semibold bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-50 cursor-pointer"
                                  >
                                    Áp dụng từ Tập {rel.proposed_vol}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={resolvingProposalId === rel.id}
                                    onClick={() =>
                                      void handleResolveProposal(
                                        rel,
                                        'update_all',
                                      )
                                    }
                                    className="!min-h-0 px-2 py-1 rounded-lg text-[11px] font-medium border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
                                  >
                                    Cập nhật quá khứ
                                  </button>
                                  <button
                                    type="button"
                                    disabled={resolvingProposalId === rel.id}
                                    onClick={() =>
                                      void handleResolveProposal(
                                        rel,
                                        'keep_old',
                                      )
                                    }
                                    className="!min-h-0 px-2 py-1 rounded-lg text-[11px] font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                                  >
                                    Giữ cũ
                                  </button>
                                </div>
                              </div>
                            )}
                          </td>

                          <td className="px-2.5 py-2">
                            <div className="flex items-center justify-end gap-1">
                              <button
                                type="button"
                                title="Duyệt cặp xưng hô"
                                aria-label={`Duyệt ${rel.source_name} tới ${rel.target_name}`}
                                onClick={() => void handleApproveRel(rel, false)}
                                className="p-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                              >
                                <Check className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                title={
                                  rel.is_locked
                                    ? 'Mở khóa cặp xưng hô'
                                    : 'Duyệt & Khóa cố định cho các tập sau'
                                }
                                aria-label={
                                  rel.is_locked
                                    ? `Mở khóa ${rel.source_name} tới ${rel.target_name}`
                                    : `Khóa ${rel.source_name} tới ${rel.target_name}`
                                }
                                onClick={() =>
                                  rel.is_locked
                                    ? void handleToggleLock(rel)
                                    : void handleApproveRel(rel, true)
                                }
                                className={`p-1.5 rounded-lg border transition-colors cursor-pointer ${
                                  rel.is_locked
                                    ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300'
                                    : 'border-emerald-600 bg-emerald-600 hover:bg-emerald-700 text-white'
                                }`}
                              >
                                {rel.is_locked ? (
                                  <Unlock className="w-3.5 h-3.5" />
                                ) : (
                                  <Lock className="w-3.5 h-3.5" />
                                )}
                              </button>
                              <button
                                type="button"
                                title="Xóa cặp quan hệ"
                                aria-label={`Xóa ${rel.source_name} tới ${rel.target_name}`}
                                onClick={() => void handleDeleteRel(rel)}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: XML PREVIEW & DOWNLOAD */}
      {subTab === 'xml' && (
        <div className="space-y-4">
          {statusInfo && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <div className="lg:col-span-2 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Tóm tắt tập (VOLUME_SUMMARY)
                </div>
                <p className="text-sm text-slate-700 dark:text-zinc-200 leading-relaxed whitespace-pre-wrap">
                  {statusInfo.volume_summary ||
                    'Chưa có tóm tắt tập. Hãy chạy MAP PHASE và REDUCE & MERGE.'}
                </p>
              </div>
              <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  RTAS Analytics
                </div>
                <div className="flex items-baseline gap-4">
                  <div>
                    <div className="text-[11px] text-slate-400">Baseline</div>
                    <div className="text-xl font-bold text-slate-900 dark:text-zinc-100">
                      {statusInfo.rtas_baseline.toFixed(1)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">Current Avg</div>
                    <div className="text-xl font-bold text-indigo-600 dark:text-indigo-400">
                      {statusInfo.rtas_current_avg.toFixed(1)}
                    </div>
                  </div>
                </div>
                <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                  {statusInfo.rtas_drift || 'Chưa có phân tích RTAS Drift.'}
                </p>
              </div>
            </div>
          )}

          <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 font-mono">
                  vol{selectedVolume.volume_number}_continuity_pack.xml
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  Render deterministic 100% từ SQLite — chỉ gồm thuật ngữ{' '}
                  <code>approved</code> có mặt trong tập.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyXml()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Sao chép XML
                </button>
                <a
                  href={getContinuityXmlDownloadUrl(selectedVolume.id)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white"
                >
                  <Download className="w-3.5 h-3.5" />
                  Tải XML
                </a>
              </div>
            </div>

            <pre className="p-5 text-xs font-mono text-slate-800 dark:text-zinc-200 bg-slate-50 dark:bg-zinc-950 overflow-x-auto max-h-[60vh] overflow-y-auto leading-relaxed">
              {xmlContent || '<!-- Chưa có dữ liệu XML -->'}
            </pre>
          </div>
        </div>
      )}

      {/* Add Character Modal */}
      {charModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                Thêm nhân vật vào Roster
              </h3>
              <button
                type="button"
                onClick={() => setCharModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleAddCharacter} className="p-6 space-y-3.5 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Tên gốc (JA/ZH/KO) *
                  </label>
                  <input
                    type="text"
                    required
                    value={newCharForm.canonical_name}
                    onChange={(e) =>
                      setNewCharForm({
                        ...newCharForm,
                        canonical_name: e.target.value,
                      })
                    }
                    placeholder="Nhập tên gốc..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Tên hiển thị *
                  </label>
                  <input
                    type="text"
                    required
                    value={newCharForm.display_name}
                    onChange={(e) =>
                      setNewCharForm({
                        ...newCharForm,
                        display_name: e.target.value,
                      })
                    }
                    placeholder="Nhập tên hiển thị..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Biệt danh
                </label>
                <input
                  type="text"
                  value={newCharForm.aliases}
                  onChange={(e) =>
                    setNewCharForm({ ...newCharForm, aliases: e.target.value })
                  }
                  placeholder="Nhập biệt danh, cách nhau bằng dấu |..."
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Archetype
                  </label>
                  <select
                    value={newCharForm.archetype}
                    onChange={(e) =>
                      setNewCharForm({
                        ...newCharForm,
                        archetype: e.target.value,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    {CHARACTER_ARCHETYPES.map((a) => (
                      <option key={a} value={a}>
                        {ARCHETYPE_LABELS[a] ?? a}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Xưng hô mặc định
                  </label>
                  <PronounCombobox
                    value={newCharForm.default_pair}
                    onChange={(val) =>
                      setNewCharForm({
                        ...newCharForm,
                        default_pair: val,
                      })
                    }
                    placeholder="VD: Tôi-Cậu"
                    ariaLabel="Xưng hô mặc định của nhân vật mới"
                    inputClassName="px-3 py-2 text-sm rounded-xl bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Xuất hiện tập này
                  </label>
                  <select
                    value={newCharForm.appearance}
                    onChange={(e) =>
                      setNewCharForm({
                        ...newCharForm,
                        appearance: e.target.value as CharacterAppearance,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    <option value="ACTUAL">ACTUAL</option>
                    <option value="MENTIONED">MENTIONED</option>
                  </select>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setCharModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-sm font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                >
                  Lưu nhân vật
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Relationship Modal */}
      {relModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                Thêm cặp xưng hô có hướng (A → B)
              </h3>
              <button
                type="button"
                onClick={() => setRelModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleAddRelationship} className="p-6 space-y-3.5 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Người nói (Source)
                  </label>
                  <select
                    value={newRelForm.source_char_id}
                    onChange={(e) =>
                      setNewRelForm({
                        ...newRelForm,
                        source_char_id: Number(e.target.value),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    {characters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.display_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Người nghe (Target)
                  </label>
                  <select
                    value={newRelForm.target_char_id}
                    onChange={(e) =>
                      setNewRelForm({
                        ...newRelForm,
                        target_char_id: Number(e.target.value),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    {characters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.display_name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Cặp xưng hô (chọn gợi ý hoặc gõ tay) *
                </label>
                <PronounCombobox
                  value={newRelForm.pair_pronoun}
                  onChange={(val) =>
                    setNewRelForm({
                      ...newRelForm,
                      pair_pronoun: val,
                    })
                  }
                  placeholder="VD: Tôi-Cậu, Em-Anh, Ta-Ngươi..."
                  ariaLabel="Cặp xưng hô cho quan hệ mới"
                  inputClassName="px-3 py-2 text-sm rounded-xl bg-slate-50 dark:bg-zinc-950"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Ghi chú quan hệ
                </label>
                <input
                  type="text"
                  value={newRelForm.notes}
                  onChange={(e) =>
                    setNewRelForm({ ...newRelForm, notes: e.target.value })
                  }
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newRelForm.is_locked}
                  onChange={(e) =>
                    setNewRelForm({
                      ...newRelForm,
                      is_locked: e.target.checked,
                    })
                  }
                  className="rounded border-slate-300 text-indigo-600"
                />
                <span>Khóa ngay (Lock) để giữ cố định ở tất cả các tập sau</span>
              </label>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setRelModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-sm font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                >
                  Tạo cặp quan hệ
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}

function EditableInlineText({
  value,
  placeholder,
  onSave,
  className = '',
}: {
  value: string
  placeholder: string
  onSave: (next: string) => void
  className?: string
}) {
  const [draft, setDraft] = useState(value)

  useEffect(() => {
    setDraft(value)
  }, [value])

  return (
    <input
      type="text"
      value={draft}
      placeholder={placeholder}
      title={draft || placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft !== value) onSave(draft)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        else if (e.key === 'Escape') {
          setDraft(value)
          e.currentTarget.blur()
        }
      }}
      className={`w-full px-2 py-1 rounded-md border border-transparent hover:border-slate-200 dark:hover:border-zinc-700 focus:border-indigo-500 bg-transparent focus:bg-white dark:focus:bg-zinc-950 text-xs focus:outline-none ${className}`}
    />
  )
}
