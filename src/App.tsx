import { useEffect, useState } from 'react';
import Dashboard from './dashboard/Dashboard';
import { parseRoute } from './dashboard/state';
import { GuestEntry } from './landing/Auth';
import Landing from './landing/Landing';
import Team from './landing/Team';

export default function App() {
  const [route, setRoute] = useState(window.location.hash);
  useEffect(() => {
    const change = () => {
      setRoute(window.location.hash);
      if (window.location.hash.startsWith('#/')) window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  if (route.startsWith('#/dashboard')) return <Dashboard page={parseRoute(route).page} />;
  if (['#/login', '#/register', '#/forgot-password'].includes(route.split('?')[0])) return <GuestEntry />;
  if (route.startsWith('#/team')) return <Team />;
  return <Landing />;
}
