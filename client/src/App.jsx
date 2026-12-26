import { Route, Routes, useParams } from 'react-router-dom'
import Layout from './components/Layout'
import RequireAuth from './components/RequireAuth'
import Home from './pages/Home'
import SelectRepository from './pages/SelectRepository'
import RepoDetail from './pages/RepoDetail'
import MyRepositories from './pages/MyRepositories'

// Remount RepoDetail on repo change so all local state (prepare progress, tabs,
// file view) resets cleanly without state-sync effects.
function RepoDetailRoute() {
  const { id } = useParams()
  return <RepoDetail key={id} />
}

function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<Home />} />
        <Route element={<RequireAuth />}>
          <Route path="/repos" element={<SelectRepository />} />
          <Route path="/repos/:id" element={<RepoDetailRoute />} />
          <Route path="/my" element={<MyRepositories />} />
        </Route>
        <Route path="*" element={<Home />} />
      </Route>
    </Routes>
  )
}

export default App