import MovementHistoryTable from '../components/MovementHistoryTable'
import { useSite } from '../sites/useSite'

export default function MovementHistoryPage() {
  const { selectedSite, selectedSiteId, sites } = useSite()

  return (
    <section className="movement-history-page">
      <header className="page-heading">
        <p className="eyebrow">Inventory audit trail</p>
        <h1>Stock movement history</h1>
        <p>
          Append-only transactions{selectedSite ? ` for ${selectedSite.code} · ${selectedSite.name}` : ` across ${sites.length} authorized site(s)`}.
        </p>
      </header>
      <MovementHistoryTable siteId={selectedSiteId || undefined} />
    </section>
  )
}
