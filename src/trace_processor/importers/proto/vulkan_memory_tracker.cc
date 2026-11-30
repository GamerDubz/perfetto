/*
 * Copyright (C) 2019 The Android Open Source Project
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#include "src/trace_processor/importers/proto/vulkan_memory_tracker.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <utility>
#include <vector>

#include "perfetto/ext/base/small_vector.h"
#include "perfetto/ext/base/string_utils.h"
#include "perfetto/ext/base/string_view.h"
#include "src/trace_processor/importers/common/event_tracker.h"
#include "src/trace_processor/importers/common/track_tracker.h"
#include "src/trace_processor/importers/common/tracks.h"
#include "src/trace_processor/importers/common/tracks_common.h"
#include "src/trace_processor/storage/trace_storage.h"
#include "src/trace_processor/types/trace_processor_context.h"

namespace perfetto::trace_processor {

namespace {

// Vulkan flag bitmasks from the Khronos specification (vulkan_core.h) used to
// classify allocations into semantic usage clusters without depending on
// Vulkan headers.
constexpr uint32_t kVkMemoryPropertyHostVisibleBit = 0x00000002;
constexpr uint32_t kVkMemoryPropertyLazilyAllocatedBit = 0x00000010;

constexpr uint64_t kVkBufferUsageTransferSrcBit = 0x00000001;
constexpr uint64_t kVkBufferUsageTransferDstBit = 0x00000002;
constexpr uint64_t kVkBufferUsageUniformTexelBufferBit = 0x00000004;
constexpr uint64_t kVkBufferUsageStorageTexelBufferBit = 0x00000008;
constexpr uint64_t kVkBufferUsageUniformBufferBit = 0x00000010;
constexpr uint64_t kVkBufferUsageStorageBufferBit = 0x00000020;
constexpr uint64_t kVkBufferUsageIndexBufferBit = 0x00000040;
constexpr uint64_t kVkBufferUsageVertexBufferBit = 0x00000080;
constexpr uint64_t kVkBufferUsageIndirectBufferBit = 0x00000100;
constexpr uint64_t kVkBufferUsageConditionalRenderingBit = 0x00000200;
constexpr uint64_t kVkBufferUsageShaderBindingTableBit = 0x00000400;
constexpr uint64_t kVkBufferUsageTransformFeedbackBit = 0x00000800;
constexpr uint64_t kVkBufferUsageTransformFeedbackCounterBit = 0x00001000;
constexpr uint64_t kVkBufferUsageAccelStructBuildInputBit = 0x00080000;
constexpr uint64_t kVkBufferUsageAccelStructStorageBit = 0x00100000;

constexpr uint64_t kVkImageUsageSampledBit = 0x00000004;
constexpr uint64_t kVkImageUsageStorageBit = 0x00000008;
constexpr uint64_t kVkImageUsageColorAttachmentBit = 0x00000010;
constexpr uint64_t kVkImageUsageDepthStencilAttachmentBit = 0x00000020;
constexpr uint64_t kVkImageUsageTransientAttachmentBit = 0x00000040;

constexpr int64_t kVkObjectTypeBuffer = 9;
constexpr int64_t kVkObjectTypeImage = 10;

constexpr std::array<const char*, 16> kClusterNames = {
    "unbound_memory",       "driver",
    "staging_transfer",     "ray_tracing",
    "indirect_gpu_driven",  "compute_storage",
    "uniform_constants",    "geometry_mesh",
    "transform_feedback",   "general_buffer",
    "transient_memoryless", "storage_compute_image",
    "depth_stencil_target", "color_render_target",
    "static_texture",       "general_image",
};

constexpr auto kDriverScopeBlueprint = tracks::CounterBlueprint(
    "vulkan_driver_mem",
    tracks::UnknownUnitBlueprint(),
    tracks::DimensionBlueprints(
        tracks::kProcessDimensionBlueprint,
        tracks::StringDimensionBlueprint("vulkan_allocation_scope")),
    tracks::FnNameBlueprint([](UniquePid, base::StringView scope) {
      return base::StackString<1024>("vulkan.mem.driver.scope.%.*s",
                                     int(scope.size()), scope.data());
    }));

constexpr auto kDeviceMemoryAllocBlueprint = tracks::CounterBlueprint(
    "vulkan_device_mem_allocation",
    tracks::UnknownUnitBlueprint(),
    tracks::DimensionBlueprints(
        tracks::kProcessDimensionBlueprint,
        tracks::UintDimensionBlueprint("vulkan_memory_type")),
    tracks::FnNameBlueprint([](UniquePid, uint32_t type) {
      return base::StackString<1024>(
          "vulkan.mem.device.memory.type.%u.allocation", type);
    }));

constexpr auto kDeviceMemoryBindBlueprint = tracks::CounterBlueprint(
    "vulkan_device_mem_bind",
    tracks::UnknownUnitBlueprint(),
    tracks::DimensionBlueprints(
        tracks::kProcessDimensionBlueprint,
        tracks::UintDimensionBlueprint("vulkan_memory_type")),
    tracks::FnNameBlueprint([](UniquePid, uint32_t type) {
      return base::StackString<1024>("vulkan.mem.device.memory.type.%u.bind",
                                     type);
    }));

constexpr auto kAppUsageBlueprint = tracks::CounterBlueprint(
    "vulkan_mem_app_usage",
    tracks::UnknownUnitBlueprint(),
    tracks::DimensionBlueprints(
        tracks::kProcessDimensionBlueprint,
        tracks::StringDimensionBlueprint("vulkan_memory_cluster")),
    tracks::FnNameBlueprint([](UniquePid, base::StringView cluster) {
      return base::StackString<1024>("vulkan.mem.app.usage.%.*s",
                                     int(cluster.size()), cluster.data());
    }));

constexpr auto kDriverUsageBlueprint = tracks::CounterBlueprint(
    "vulkan_mem_driver_usage",
    tracks::UnknownUnitBlueprint(),
    tracks::DimensionBlueprints(
        tracks::kProcessDimensionBlueprint,
        tracks::StringDimensionBlueprint("vulkan_memory_cluster")),
    tracks::FnNameBlueprint([](UniquePid, base::StringView cluster) {
      return base::StackString<1024>("vulkan.mem.driver.usage.%.*s",
                                     int(cluster.size()), cluster.data());
    }));

template <typename DirtyVec>
void RecordTotalDelta(std::unordered_map<StringId, int64_t>* totals,
                      DirtyVec* dirty,
                      StringId series,
                      int64_t delta) {
  if (series.is_null() || delta == 0) {
    return;
  }
  int64_t& total = (*totals)[series];
  bool seen = false;
  for (const auto& entry : *dirty) {
    if (entry.first == series) {
      seen = true;
      break;
    }
  }
  if (!seen) {
    dirty->emplace_back(series, total);
  }
  total += delta;
}

template <typename Blueprint, typename DirtyVec>
void PushUsageDeltas(TraceProcessorContext* context,
                     UniquePid upid,
                     int64_t ts,
                     const Blueprint& blueprint,
                     const std::unordered_map<StringId, int64_t>& totals,
                     const DirtyVec& dirty) {
  for (const auto& [series, prev_val] : dirty) {
    auto it = totals.find(series);
    int64_t new_val = it != totals.end() ? it->second : 0;
    if (new_val != prev_val) {
      base::StringView name = context->storage->GetString(series);
      TrackId track = context->track_tracker->InternTrack(
          blueprint, tracks::Dimensions(upid, name));
      context->event_tracker->PushCounter(ts, static_cast<double>(new_val),
                                          track);
    }
  }
}

}  // namespace

VulkanMemoryTracker::VulkanMemoryTracker(TraceProcessorContext* context)
    : context_(context),
      offset_key_id_(context->storage->InternString("offset")),
      object_type_key_id_(context->storage->InternString("object_type")),
      cluster_key_id_(context->storage->InternString("cluster")) {
  static constexpr std::array kEventSources = {
      "UNSPECIFIED",       "DRIVER",     "DEVICE",
      "GPU_DEVICE_MEMORY", "GPU_BUFFER", "GPU_IMAGE",
  };
  for (const auto& event_source : kEventSources) {
    source_strs_id_.emplace_back(context_->storage->InternString(event_source));
  }

  static constexpr std::array kEventOperations = {
      "UNSPECIFIED", "CREATE",        "DESTROY",
      "BIND",        "DESTROY_BOUND", "ANNOTATIONS",
  };
  for (const auto& event_operation : kEventOperations) {
    operation_strs_id_.emplace_back(
        context_->storage->InternString(event_operation));
  }

  static constexpr std::array kEventScopes = {
      "UNSPECIFIED", "COMMAND", "OBJECT", "CACHE", "DEVICE", "INSTANCE",
  };
  for (const auto& event_scope : kEventScopes) {
    scope_strs_id_.emplace_back(context_->storage->InternString(event_scope));
  }

  static_assert(kClusterNames.size() == static_cast<size_t>(Cluster::kCount));
  for (size_t i = 0; i < kClusterNames.size(); ++i) {
    cluster_strs_id_[i] = context_->storage->InternString(kClusterNames[i]);
  }
}

StringId VulkanMemoryTracker::FindSourceString(
    VulkanMemoryEvent::Source source) {
  return source_strs_id_[static_cast<size_t>(source)];
}

StringId VulkanMemoryTracker::FindOperationString(
    VulkanMemoryEvent::Operation operation) {
  return operation_strs_id_[static_cast<size_t>(operation)];
}

StringId VulkanMemoryTracker::FindAllocationScopeString(
    VulkanMemoryEvent::AllocationScope scope) {
  return scope_strs_id_[static_cast<size_t>(scope)];
}

VulkanMemoryTracker::Cluster VulkanMemoryTracker::ClassifyBufferCluster(
    uint64_t usage_flags,
    uint32_t mem_flags) {
  constexpr uint64_t kFunctionalBufferUsageFlags =
      kVkBufferUsageVertexBufferBit | kVkBufferUsageIndexBufferBit |
      kVkBufferUsageUniformBufferBit | kVkBufferUsageStorageBufferBit |
      kVkBufferUsageUniformTexelBufferBit |
      kVkBufferUsageStorageTexelBufferBit | kVkBufferUsageIndirectBufferBit |
      kVkBufferUsageAccelStructStorageBit |
      kVkBufferUsageAccelStructBuildInputBit |
      kVkBufferUsageShaderBindingTableBit | kVkBufferUsageTransformFeedbackBit |
      kVkBufferUsageTransformFeedbackCounterBit |
      kVkBufferUsageConditionalRenderingBit;

  if ((mem_flags & kVkMemoryPropertyHostVisibleBit) &&
      (usage_flags &
       (kVkBufferUsageTransferSrcBit | kVkBufferUsageTransferDstBit)) &&
      !(usage_flags & kFunctionalBufferUsageFlags)) {
    return Cluster::kStagingTransfer;
  }
  if (usage_flags & (kVkBufferUsageAccelStructStorageBit |
                     kVkBufferUsageAccelStructBuildInputBit |
                     kVkBufferUsageShaderBindingTableBit)) {
    return Cluster::kRayTracing;
  }
  if (usage_flags & (kVkBufferUsageIndirectBufferBit |
                     kVkBufferUsageConditionalRenderingBit)) {
    return Cluster::kIndirectGpuDriven;
  }
  if (usage_flags &
      (kVkBufferUsageStorageBufferBit | kVkBufferUsageStorageTexelBufferBit)) {
    return Cluster::kComputeStorage;
  }
  if (usage_flags &
      (kVkBufferUsageUniformBufferBit | kVkBufferUsageUniformTexelBufferBit)) {
    return Cluster::kUniformConstants;
  }
  if (usage_flags &
      (kVkBufferUsageVertexBufferBit | kVkBufferUsageIndexBufferBit)) {
    return Cluster::kGeometryMesh;
  }
  if (usage_flags & (kVkBufferUsageTransformFeedbackBit |
                     kVkBufferUsageTransformFeedbackCounterBit)) {
    return Cluster::kTransformFeedback;
  }
  return Cluster::kGeneralBuffer;
}

VulkanMemoryTracker::Cluster VulkanMemoryTracker::ClassifyImageCluster(
    uint64_t usage_flags,
    uint32_t mem_flags) {
  if ((usage_flags & kVkImageUsageTransientAttachmentBit) ||
      (mem_flags & kVkMemoryPropertyLazilyAllocatedBit)) {
    return Cluster::kTransientMemoryless;
  }
  if (usage_flags & kVkImageUsageStorageBit) {
    return Cluster::kStorageComputeImage;
  }
  if (usage_flags & kVkImageUsageDepthStencilAttachmentBit) {
    return Cluster::kDepthStencilTarget;
  }
  if (usage_flags & kVkImageUsageColorAttachmentBit) {
    return Cluster::kColorRenderTarget;
  }
  if (usage_flags & kVkImageUsageSampledBit) {
    return Cluster::kStaticTexture;
  }
  return Cluster::kGeneralImage;
}

void VulkanMemoryTracker::AttachBinding(ProcessState* proc,
                                        const BindingKey& key,
                                        const BindingState& state) {
  proc->bindings[key] = state;
  if (state.device_memory != 0) {
    proc->block_bindings[state.device_memory].push_back(key);
  }
}

void VulkanMemoryTracker::DetachBinding(ProcessState* proc,
                                        const BindingKey& key) {
  auto it = proc->bindings.find(key);
  if (it == proc->bindings.end()) {
    return;
  }
  int64_t dm = it->second.device_memory;
  proc->bindings.erase(it);
  if (dm != 0) {
    if (auto bit = proc->block_bindings.find(dm);
        bit != proc->block_bindings.end()) {
      auto& vec = bit->second;
      for (size_t i = 0; i < vec.size(); ++i) {
        if (vec[i] == key) {
          vec[i] = vec.back();
          vec.pop_back();
          break;
        }
      }
      if (vec.empty()) {
        proc->block_bindings.erase(bit);
      }
    }
  }
}

// Bindings still attached to a freed block no longer hold memory. Drops them so
// that they leave both app-usage and device-memory-bind totals and are not
// matched against a later block that reuses the same handle.
void VulkanMemoryTracker::ReleaseBlockBindings(
    UniquePid upid,
    int64_t ts,
    ProcessState* proc,
    int64_t device_memory,
    DirtyTotals* dirty_app_clusters) {
  auto it = proc->block_bindings.find(device_memory);
  if (it == proc->block_bindings.end()) {
    return;
  }
  base::SmallVector<std::pair<uint32_t, int64_t>, 4> bind_deltas;
  for (const BindingKey& key : it->second) {
    auto bit = proc->bindings.find(key);
    if (bit == proc->bindings.end()) {
      continue;
    }
    RecordTotalDelta(&proc->app_usage_totals, dirty_app_clusters,
                     bit->second.cluster, -bit->second.size);
    if (bit->second.size != 0) {
      bool found = false;
      for (auto& entry : bind_deltas) {
        if (entry.first == bit->second.memory_type) {
          entry.second -= bit->second.size;
          found = true;
          break;
        }
      }
      if (!found) {
        bind_deltas.emplace_back(bit->second.memory_type, -bit->second.size);
      }
    }
    proc->bindings.erase(bit);
  }
  proc->block_bindings.erase(it);
  for (const auto& [memory_type, delta] : bind_deltas) {
    UpdateDeviceMemoryBindCounter(upid, ts, proc, memory_type, delta);
  }
}

int64_t VulkanMemoryTracker::CoveredBytes(const ProcessState& proc,
                                          int64_t device_memory,
                                          int64_t block_size) {
  if (device_memory == 0 || block_size <= 0) {
    return 0;
  }
  auto bit = proc.block_bindings.find(device_memory);
  if (bit == proc.block_bindings.end() || bit->second.empty()) {
    return 0;
  }
  std::vector<std::pair<int64_t, int64_t>> ranges;
  ranges.reserve(bit->second.size());
  for (const BindingKey& key : bit->second) {
    auto it = proc.bindings.find(key);
    if (it == proc.bindings.end()) {
      continue;
    }
    const BindingState& binding = it->second;
    if (binding.size <= 0 || binding.offset < 0 ||
        binding.offset >= block_size) {
      continue;
    }
    int64_t end =
        binding.offset + std::min(binding.size, block_size - binding.offset);
    if (end > binding.offset) {
      ranges.emplace_back(binding.offset, end);
    }
  }
  if (ranges.empty()) {
    return 0;
  }
  std::sort(ranges.begin(), ranges.end());
  int64_t covered = 0;
  int64_t cur_start = ranges[0].first;
  int64_t cur_end = ranges[0].second;
  for (size_t i = 1; i < ranges.size(); ++i) {
    if (ranges[i].first <= cur_end) {
      cur_end = std::max(cur_end, ranges[i].second);
    } else {
      covered += cur_end - cur_start;
      cur_start = ranges[i].first;
      cur_end = ranges[i].second;
    }
  }
  covered += cur_end - cur_start;
  return covered;
}

void VulkanMemoryTracker::RecomputeBlockUnbound(
    ProcessState* proc,
    int64_t device_memory,
    DirtyTotals* dirty_app_clusters) {
  auto it = proc->blocks.find(device_memory);
  if (it == proc->blocks.end() || !it->second.live) {
    return;
  }
  BlockState& block = it->second;
  int64_t new_unbound =
      block.size > 0
          ? std::max<int64_t>(
                0, block.size - CoveredBytes(*proc, device_memory, block.size))
          : 0;
  int64_t delta = new_unbound - block.unbound_bytes;
  if (delta != 0) {
    block.unbound_bytes = new_unbound;
    RecordTotalDelta(&proc->app_usage_totals, dirty_app_clusters,
                     ClusterStringId(Cluster::kUnboundMemory), delta);
  }
}

void VulkanMemoryTracker::UpdateDeviceMemoryAllocCounter(UniquePid upid,
                                                         int64_t ts,
                                                         ProcessState* proc,
                                                         uint32_t memory_type,
                                                         int64_t delta) {
  if (delta == 0) {
    return;
  }
  int64_t& counter = proc->device_memory_alloc_counters[memory_type];
  counter += delta;
  TrackId track = context_->track_tracker->InternTrack(
      kDeviceMemoryAllocBlueprint, tracks::Dimensions(upid, memory_type));
  context_->event_tracker->PushCounter(ts, static_cast<double>(counter), track);
}

void VulkanMemoryTracker::UpdateDeviceMemoryBindCounter(UniquePid upid,
                                                        int64_t ts,
                                                        ProcessState* proc,
                                                        uint32_t memory_type,
                                                        int64_t delta) {
  if (delta == 0) {
    return;
  }
  int64_t& counter = proc->device_memory_bind_counters[memory_type];
  counter += delta;
  TrackId track = context_->track_tracker->InternTrack(
      kDeviceMemoryBindBlueprint, tracks::Dimensions(upid, memory_type));
  context_->event_tracker->PushCounter(ts, static_cast<double>(counter), track);
}

void VulkanMemoryTracker::UpdateDriverScopeCounter(UniquePid upid,
                                                   int64_t ts,
                                                   ProcessState* proc,
                                                   uint32_t allocation_scope,
                                                   int64_t delta) {
  if (delta == 0 || allocation_scope == VulkanMemoryEvent::SCOPE_UNSPECIFIED ||
      allocation_scope >= scope_strs_id_.size()) {
    return;
  }
  int64_t& counter = proc->driver_scope_counters[allocation_scope];
  counter += delta;
  base::StringView scope_name =
      context_->storage->GetString(scope_strs_id_[allocation_scope]);
  TrackId track = context_->track_tracker->InternTrack(
      kDriverScopeBlueprint, tracks::Dimensions(upid, scope_name));
  context_->event_tracker->PushCounter(ts, static_cast<double>(counter), track);
}

StringId VulkanMemoryTracker::ProcessDeviceMemoryEvent(
    UniquePid upid,
    ProcessState* proc,
    const VulkanMemoryEvent::Decoder& event,
    DirtyTotals* dirty_app_totals) {
  const StringId unbound_id = ClusterStringId(Cluster::kUnboundMemory);
  const auto op = static_cast<VulkanMemoryEvent::Operation>(event.operation());
  const int64_t ts = event.timestamp();
  const int64_t device_memory =
      event.has_device_memory() ? static_cast<int64_t>(event.device_memory())
                                : 0;
  const int64_t size =
      event.has_memory_size() ? static_cast<int64_t>(event.memory_size()) : 0;
  const uint32_t memory_type = static_cast<uint32_t>(event.memory_type());

  if (op == VulkanMemoryEvent::OP_CREATE) {
    BlockState& block = proc->blocks[device_memory];
    int64_t old_size = 0;
    uint32_t old_memory_type = 0;
    bool was_live = block.live;
    if (was_live) {
      old_size = block.size;
      old_memory_type = block.memory_type;
      if (block.unbound_bytes != 0) {
        RecordTotalDelta(&proc->app_usage_totals, dirty_app_totals, unbound_id,
                         -block.unbound_bytes);
        block.unbound_bytes = 0;
      }
      // Clear stale bindings attached to the unfreed handle before computing
      // unbound bytes for the new allocation.
      ReleaseBlockBindings(upid, ts, proc, device_memory, dirty_app_totals);
    }
    block.mem_flags =
        event.has_memory_property_flags() ? event.memory_property_flags() : 0;
    block.memory_type = memory_type;
    block.size = size;
    block.live = true;
    if (was_live && old_memory_type == memory_type) {
      UpdateDeviceMemoryAllocCounter(upid, ts, proc, memory_type,
                                     size - old_size);
    } else {
      if (was_live) {
        UpdateDeviceMemoryAllocCounter(upid, ts, proc, old_memory_type,
                                       -old_size);
      }
      UpdateDeviceMemoryAllocCounter(upid, ts, proc, memory_type, size);
    }
    RecomputeBlockUnbound(proc, device_memory, dirty_app_totals);
  } else if (op == VulkanMemoryEvent::OP_DESTROY) {
    auto it = proc->blocks.find(device_memory);
    if (it != proc->blocks.end()) {
      if (it->second.live) {
        UpdateDeviceMemoryAllocCounter(upid, ts, proc, it->second.memory_type,
                                       -it->second.size);
        if (it->second.unbound_bytes != 0) {
          RecordTotalDelta(&proc->app_usage_totals, dirty_app_totals,
                           unbound_id, -it->second.unbound_bytes);
        }
      }
      proc->blocks.erase(it);
    }
    ReleaseBlockBindings(upid, ts, proc, device_memory, dirty_app_totals);
  }
  return unbound_id;
}

StringId VulkanMemoryTracker::ProcessResourceEvent(
    UniquePid upid,
    ProcessState* proc,
    const VulkanMemoryEvent::Decoder& event,
    int64_t offset,
    StringId annotation_cluster,
    DirtyTotals* dirty_app_totals) {
  const auto source = static_cast<VulkanMemoryEvent::Source>(event.source());
  const auto op = static_cast<VulkanMemoryEvent::Operation>(event.operation());
  const int64_t ts = event.timestamp();
  const int64_t device_memory =
      event.has_device_memory() ? static_cast<int64_t>(event.device_memory())
                                : 0;
  const int64_t object_handle =
      event.has_object_handle() ? static_cast<int64_t>(event.object_handle())
                                : 0;
  const int64_t size =
      event.has_memory_size() ? static_cast<int64_t>(event.memory_size()) : 0;
  const uint32_t memory_type = static_cast<uint32_t>(event.memory_type());

  uint32_t mem_flags = 0;
  if (auto bit = proc->blocks.find(device_memory); bit != proc->blocks.end()) {
    mem_flags = bit->second.mem_flags;
  }

  StringId cluster = kNullStringId;
  if (event.has_usage_flags()) {
    cluster = ClusterStringId(
        (source == VulkanMemoryEvent::SOURCE_BUFFER)
            ? ClassifyBufferCluster(event.usage_flags(), mem_flags)
            : ClassifyImageCluster(event.usage_flags(), mem_flags));
  } else if (!annotation_cluster.is_null()) {
    cluster = annotation_cluster;
  }

  BindingKey bkey{static_cast<int32_t>(source), object_handle};
  if (op == VulkanMemoryEvent::OP_BIND) {
    if (cluster.is_null()) {
      cluster = ClusterStringId((source == VulkanMemoryEvent::SOURCE_BUFFER)
                                    ? ClassifyBufferCluster(0, mem_flags)
                                    : ClassifyImageCluster(0, mem_flags));
    }
    int64_t old_dm = 0;
    int64_t old_size = 0;
    uint32_t old_memory_type = 0;
    if (auto old_it = proc->bindings.find(bkey);
        old_it != proc->bindings.end()) {
      old_dm = old_it->second.device_memory;
      old_size = old_it->second.size;
      old_memory_type = old_it->second.memory_type;
      RecordTotalDelta(&proc->app_usage_totals, dirty_app_totals,
                       old_it->second.cluster, -old_it->second.size);
      DetachBinding(proc, bkey);
    }
    if (size > 0) {
      AttachBinding(
          proc, bkey,
          BindingState{device_memory, offset, size, memory_type, cluster});
      RecordTotalDelta(&proc->app_usage_totals, dirty_app_totals, cluster,
                       size);
    }
    if (old_size > 0 && size > 0 && old_memory_type == memory_type) {
      UpdateDeviceMemoryBindCounter(upid, ts, proc, memory_type,
                                    size - old_size);
    } else {
      if (old_size > 0) {
        UpdateDeviceMemoryBindCounter(upid, ts, proc, old_memory_type,
                                      -old_size);
      }
      if (size > 0) {
        UpdateDeviceMemoryBindCounter(upid, ts, proc, memory_type, size);
      }
    }
    if (old_dm != 0 && old_dm != device_memory) {
      RecomputeBlockUnbound(proc, old_dm, dirty_app_totals);
    }
    if (device_memory != 0) {
      RecomputeBlockUnbound(proc, device_memory, dirty_app_totals);
    }
  } else if (op == VulkanMemoryEvent::OP_DESTROY_BOUND) {
    if (auto old_it = proc->bindings.find(bkey);
        old_it != proc->bindings.end()) {
      // Label the row with the cluster whose total is decremented.
      cluster = old_it->second.cluster;
      int64_t old_dm = old_it->second.device_memory;
      RecordTotalDelta(&proc->app_usage_totals, dirty_app_totals,
                       old_it->second.cluster, -old_it->second.size);
      UpdateDeviceMemoryBindCounter(upid, ts, proc, old_it->second.memory_type,
                                    -old_it->second.size);
      DetachBinding(proc, bkey);
      if (old_dm != 0) {
        RecomputeBlockUnbound(proc, old_dm, dirty_app_totals);
      }
    } else if (cluster.is_null()) {
      cluster = ClusterStringId((source == VulkanMemoryEvent::SOURCE_BUFFER)
                                    ? ClassifyBufferCluster(0, mem_flags)
                                    : ClassifyImageCluster(0, mem_flags));
    }
  }
  return cluster;
}

StringId VulkanMemoryTracker::ProcessDriverEvent(
    UniquePid upid,
    ProcessState* proc,
    const VulkanMemoryEvent::Decoder& event,
    int64_t driver_object_type,
    StringId annotation_cluster,
    DirtyTotals* dirty_driver_totals) {
  const StringId driver_id = ClusterStringId(Cluster::kDriver);
  const auto op = static_cast<VulkanMemoryEvent::Operation>(event.operation());
  const int64_t ts = event.timestamp();
  const int64_t device_memory =
      event.has_device_memory() ? static_cast<int64_t>(event.device_memory())
                                : 0;
  const int64_t size =
      event.has_memory_size() ? static_cast<int64_t>(event.memory_size()) : 0;
  const auto allocation_scope = static_cast<uint32_t>(event.allocation_scope());

  StringId cluster = kNullStringId;
  if (event.has_usage_flags()) {
    if (driver_object_type == kVkObjectTypeBuffer) {
      cluster = ClusterStringId(ClassifyBufferCluster(event.usage_flags(), 0));
    } else if (driver_object_type == kVkObjectTypeImage) {
      cluster = ClusterStringId(ClassifyImageCluster(event.usage_flags(), 0));
    } else {
      cluster = driver_id;
    }
  } else if (!annotation_cluster.is_null()) {
    cluster = annotation_cluster;
  }

  if (op == VulkanMemoryEvent::OP_CREATE) {
    if (cluster.is_null()) {
      cluster = driver_id;
    }
    int64_t old_size = 0;
    uint32_t old_scope = 0;
    if (auto old_it = proc->driver_allocs.find(device_memory);
        old_it != proc->driver_allocs.end()) {
      old_size = old_it->second.size;
      old_scope = old_it->second.allocation_scope;
      RecordTotalDelta(&proc->driver_usage_totals, dirty_driver_totals,
                       old_it->second.cluster, -old_it->second.size);
      proc->driver_allocs.erase(old_it);
    }
    if (old_size > 0 && size > 0 && old_scope == allocation_scope) {
      UpdateDriverScopeCounter(upid, ts, proc, allocation_scope,
                               size - old_size);
    } else {
      if (old_size > 0) {
        UpdateDriverScopeCounter(upid, ts, proc, old_scope, -old_size);
      }
      if (size > 0) {
        UpdateDriverScopeCounter(upid, ts, proc, allocation_scope, size);
      }
    }
    if (size > 0) {
      proc->driver_allocs[device_memory] =
          DriverAllocState{size, allocation_scope, cluster};
      RecordTotalDelta(&proc->driver_usage_totals, dirty_driver_totals, cluster,
                       size);
    }
  } else if (op == VulkanMemoryEvent::OP_DESTROY) {
    if (auto old_it = proc->driver_allocs.find(device_memory);
        old_it != proc->driver_allocs.end()) {
      // Label the row with the cluster whose total is decremented.
      cluster = old_it->second.cluster;
      RecordTotalDelta(&proc->driver_usage_totals, dirty_driver_totals,
                       old_it->second.cluster, -old_it->second.size);
      UpdateDriverScopeCounter(upid, ts, proc, old_it->second.allocation_scope,
                               -old_it->second.size);
      proc->driver_allocs.erase(old_it);
    } else if (cluster.is_null()) {
      cluster = driver_id;
    }
  } else if (cluster.is_null()) {
    cluster = driver_id;
  }
  return cluster;
}

StringId VulkanMemoryTracker::ProcessMemoryEvent(
    UniquePid upid,
    const VulkanMemoryEvent::Decoder& event,
    int64_t offset,
    int64_t driver_object_type,
    StringId annotation_cluster) {
  ProcessState& proc = process_states_[upid];
  const auto source = static_cast<VulkanMemoryEvent::Source>(event.source());
  const int64_t ts = event.timestamp();

  DirtyTotals dirty_app_totals;
  DirtyTotals dirty_driver_totals;
  StringId cluster = kNullStringId;

  switch (source) {
    case VulkanMemoryEvent::SOURCE_DEVICE_MEMORY:
      cluster = ProcessDeviceMemoryEvent(upid, &proc, event, &dirty_app_totals);
      break;
    case VulkanMemoryEvent::SOURCE_BUFFER:
    case VulkanMemoryEvent::SOURCE_IMAGE:
      cluster = ProcessResourceEvent(upid, &proc, event, offset,
                                     annotation_cluster, &dirty_app_totals);
      break;
    case VulkanMemoryEvent::SOURCE_DRIVER:
      cluster = ProcessDriverEvent(upid, &proc, event, driver_object_type,
                                   annotation_cluster, &dirty_driver_totals);
      break;
    case VulkanMemoryEvent::SOURCE_UNSPECIFIED:
    case VulkanMemoryEvent::SOURCE_DEVICE:
      if (!annotation_cluster.is_null()) {
        cluster = annotation_cluster;
      }
      break;
  }

  PushUsageDeltas(context_, upid, ts, kAppUsageBlueprint, proc.app_usage_totals,
                  dirty_app_totals);
  PushUsageDeltas(context_, upid, ts, kDriverUsageBlueprint,
                  proc.driver_usage_totals, dirty_driver_totals);

  return cluster;
}

}  // namespace perfetto::trace_processor
