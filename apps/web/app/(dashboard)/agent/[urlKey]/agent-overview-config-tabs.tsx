'use client';

import { useSearchParams, useRouter } from 'next/navigation';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { ReactNode } from 'react';

type ConfigTab = 'profile' | 'connection' | 'model' | 'runtime' | 'heartbeats' | 'capabilities' | 'secrets' | 'budget' | 'routines' | 'danger' | 'om';

export function AgentOverviewConfigTabs({
  profile,
  connection,
  model,
  runtime,
  heartbeats,
  capabilities,
  secrets,
  budget,
  routines,
  danger,
  recentHeartbeats,
  clone,
  om,
}: {
  profile: ReactNode;
  /** #281 — external harness connection tab; null for native agents. */
  connection: ReactNode | null;
  /** null hides the tab (external harness agents have no in-product model). */
  model: ReactNode | null;
  runtime: ReactNode | null;
  heartbeats: ReactNode;
  capabilities: ReactNode | null;
  secrets: ReactNode;
  budget: ReactNode | null;
  routines: ReactNode | null;
  danger: ReactNode;
  recentHeartbeats: ReactNode;
  clone: ReactNode;
  om: ReactNode | null;
}) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const requestedConfig = (searchParams.get('config') as ConfigTab) || 'profile';
  const currentView = searchParams.get('view') || 'overview';

  // A null section means its tab is hidden; deep links to it fall back to Profile.
  const visible: Record<ConfigTab, boolean> = {
    profile: true,
    connection: connection !== null,
    model: model !== null,
    runtime: runtime !== null,
    heartbeats: true,
    capabilities: capabilities !== null,
    secrets: true,
    budget: budget !== null,
    routines: routines !== null,
    danger: true,
    om: om !== null,
  };
  const currentConfig: ConfigTab = visible[requestedConfig] ? requestedConfig : 'profile';

  const handleConfigChange = (value: string) => {
    const params = new URLSearchParams(searchParams);
    params.set('config', value);
    params.set('view', currentView);
    router.replace(`?${params.toString()}`, { scroll: false });
  };

  return (
    <div className="space-y-6">
      <Tabs value={currentConfig} onValueChange={handleConfigChange} className="w-full">
        <TabsList>
          <TabsTrigger value="profile">Profile</TabsTrigger>
          {connection && <TabsTrigger value="connection">Connection</TabsTrigger>}
          {model && <TabsTrigger value="model">Model</TabsTrigger>}
          {runtime && <TabsTrigger value="runtime">Runtime</TabsTrigger>}
          <TabsTrigger value="heartbeats">Heartbeats</TabsTrigger>
          {capabilities && <TabsTrigger value="capabilities">Capabilities</TabsTrigger>}
          <TabsTrigger value="secrets">Secrets</TabsTrigger>
          {budget && <TabsTrigger value="budget">Budget</TabsTrigger>}
          {om && <TabsTrigger value="om">Observational Memory</TabsTrigger>}
          {routines && <TabsTrigger value="routines">Routines</TabsTrigger>}
          <TabsTrigger value="danger">Danger</TabsTrigger>
        </TabsList>
        <TabsContent value="profile" className="mt-6 space-y-6">
          {profile}
        </TabsContent>
        {connection && (
          <TabsContent value="connection" className="mt-6 space-y-6">
            {connection}
          </TabsContent>
        )}
        {model && (
          <TabsContent value="model" className="mt-6 space-y-6">
            {model}
          </TabsContent>
        )}
        {runtime && (
          <TabsContent value="runtime" className="mt-6 space-y-6">
            {runtime}
          </TabsContent>
        )}
        <TabsContent value="heartbeats" className="mt-6 space-y-6">
          {heartbeats}
          {recentHeartbeats}
        </TabsContent>
        {capabilities && (
          <TabsContent value="capabilities" className="mt-6 space-y-6">
            {capabilities}
          </TabsContent>
        )}
        <TabsContent value="secrets" className="mt-6 space-y-6">
          {secrets}
        </TabsContent>
        {budget && (
          <TabsContent value="budget" className="mt-6 space-y-6">
            {budget}
          </TabsContent>
        )}
        {om && (
          <TabsContent value="om" className="mt-6 space-y-6">
            {om}
          </TabsContent>
        )}
        {routines && (
          <TabsContent value="routines" className="mt-6 space-y-6">
            {routines}
          </TabsContent>
        )}
        <TabsContent value="danger" className="mt-6 space-y-6">
          {clone}
          {danger}
        </TabsContent>
      </Tabs>
    </div>
  );
}
