import { PageScroll } from "./PageScroll"
import { LoadingStatus } from "../components/LoadingStatus/LoadingStatus"
import { GlassesProvider } from "../platform/even-hub/GlassesProvider"
import { CalendarDraftProvider } from "../features/google-calendar/draft"
import { CalendarImport } from "../features/google-calendar/CalendarImport"
import { LensHome } from "../features/meeting-recording/LensHome"
import { useLayoutEffect } from "react"
import { HashRouter, Navigate, Outlet, Route, Routes } from "react-router-dom"
import { useTranslation } from "react-i18next"
import { Page } from "../components/Page/Page"
import { useWorkspace } from "../features/workspace/context"
import { WorkspaceShell } from "../components/WorkspaceShell/WorkspaceShell"
import { AccountProvider } from "../features/account/AccountProvider"
import { WorkspaceProvider } from "../features/workspace/WorkspaceProvider"
import { LiveMeetingPage } from "../pages/LiveMeetingPage/LiveMeetingPage"
import { MeetingBriefPage } from "../pages/MeetingBriefPage/MeetingBriefPage"
import { MeetingFormPage } from "../pages/MeetingFormPage/MeetingFormPage"
import { KnowledgeBasePage } from "../pages/KnowledgeBasePage/KnowledgeBasePage"
import { MemoryPage } from "../pages/MemoryPage/MemoryPage"
import { MeetingsPage } from "../pages/MeetingsPage/MeetingsPage"
import { PeoplePage } from "../pages/PeoplePage/PeoplePage"
import { ReportPage } from "../pages/ReportPage/ReportPage"
import { SettingsPage } from "../pages/SettingsPage/SettingsPage"

import { IntegrationsPage } from "../pages/IntegrationsPage/IntegrationsPage"
import { LandingPage } from "../pages/LandingPage/LandingPage"
import { PrivacyPage } from "../pages/PrivacyPage/PrivacyPage"

function WorkspacePages() {
  const { ready, error, retry } = useWorkspace()
  const { t } = useTranslation()
  if (ready) return <Outlet />
  return <Page>{error
    ? <><p role="alert">{error}</p><button onClick={retry}>{t("Retry")}</button></>
    : <LoadingStatus>{t("Loading workspace…")}</LoadingStatus>}</Page>
}

function WorkspaceRoutes() {
  const { ready } = useWorkspace()
  useLayoutEffect(() => {
    document.title = "Bullshift"
    const { pathname, search, hash } = window.location
    if (pathname === "/auth" || pathname === "/auth/") {
      // HashRouter owns the fragment. Leave the sign-in pathname once the account is ready.
      window.history.replaceState(window.history.state, "", "/" + search + hash)
    }
  }, [])

  return <>{ready && <LensHome />}<Routes>
    <Route path="/app/auth" element={<Navigate to="/meetings" replace />} />
    <Route element={<WorkspaceShell />}>
      <Route index element={<Navigate to="/meetings" replace />} />
      <Route element={<WorkspacePages />}>
        <Route path="meetings" element={<MeetingsPage />} />
        <Route path="meetings/import" element={<CalendarImport />} />
        <Route path="meetings/new" element={<MeetingFormPage />} />
        <Route path="meetings/:meetingId" element={<MeetingBriefPage />} />
        <Route path="meetings/:meetingId/edit" element={<MeetingFormPage />} />
        <Route path="meetings/:meetingId/live" element={<LiveMeetingPage />} />
        <Route path="meetings/:meetingId/report" element={<ReportPage />} />
        <Route path="knowledge" element={<KnowledgeBasePage />} />
        <Route path="memory" element={<MemoryPage />} />
        <Route path="people/:person?" element={<PeoplePage />} />
      </Route>
      <Route path="settings/integrations" element={<IntegrationsPage />} />
      <Route path="settings" element={<SettingsPage />} />
      <Route path="auth" element={<Navigate to="/meetings" replace />} />
      <Route path="*" element={<Navigate to="/meetings" replace />} />
    </Route>
  </Routes></>
}

function Workspace() {
  return <AccountProvider><WorkspaceProvider><CalendarDraftProvider>
    <WorkspaceRoutes />
  </CalendarDraftProvider></WorkspaceProvider></AccountProvider>
}

// The landing lives only at the site root; /auth and other paths keep the sign-in flow.
function Home() {
  const { pathname } = window.location
  if (pathname === "/privacy" || pathname === "/privacy/") return <PrivacyPage />
  return pathname === "/" ? <LandingPage /> : <Workspace />
}

export function App() {
  return <HashRouter><PageScroll /><GlassesProvider><Routes>
    <Route index element={<Home />} />
    <Route path="*" element={<Workspace />} />
  </Routes></GlassesProvider></HashRouter>
}
