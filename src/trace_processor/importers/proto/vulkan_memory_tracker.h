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

#ifndef SRC_TRACE_PROCESSOR_IMPORTERS_PROTO_VULKAN_MEMORY_TRACKER_H_
#define SRC_TRACE_PROCESSOR_IMPORTERS_PROTO_VULKAN_MEMORY_TRACKER_H_

#include <array>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <unordered_map>
#include <vector>

#include "perfetto/ext/base/small_vector.h"
#include "perfetto/ext/base/string_view.h"
#include "src/trace_processor/importers/proto/packet_sequence_state_generation.h"
#include "src/trace_processor/storage/trace_storage.h"
#include "src/trace_processor/types/trace_processor_context.h"

#include "protos/perfetto/trace/gpu/vulkan_memory_event.pbzero.h"
#include "protos/perfetto/trace/profiling/profile_common.pbzero.h"

namespace perfetto::trace_processor {

class VulkanMemoryTracker {
 public:
  using VulkanMemoryEvent = protos::pbzero::VulkanMemoryEvent;

  explicit VulkanMemoryTracker(TraceProcessorContext* context);

  template <int32_t FieldId>
  StringId GetInternedString(PacketSequenceStateGeneration* state,
                             uint64_t iid) {
    auto* decoder =
        state->LookupInternedMessage<FieldId, protos::pbzero::InternedString>(
            iid);
    if (!decoder)
      return kNullStringId;
    return context_->storage->InternString(
        base::StringView(reinterpret_cast<const char*>(decoder->str().data),
                         decoder->str().size));
  }

  StringId FindSourceString(VulkanMemoryEvent::Source);
  StringId FindOperationString(VulkanMemoryEvent::Operation);
  StringId FindAllocationScopeString(VulkanMemoryEvent::AllocationScope);

  StringId offset_key_id() const { return offset_key_id_; }
  StringId object_type_key_id() const { return object_type_key_id_; }
  StringId cluster_key_id() const { return cluster_key_id_; }

  // Classifies the event's usage cluster from raw Vulkan flags (falling back
  // to |annotation_cluster| when flags are omitted) and updates both legacy
  // (`vulkan.mem.driver.scope.*`, `vulkan.mem.device.memory.type.*`) and
  // per-cluster (`vulkan.mem.{app,driver}.usage.<cluster>`) counter tracks.
  StringId ProcessMemoryEvent(UniquePid upid,
                              const VulkanMemoryEvent::Decoder& event,
                              int64_t offset,
                              int64_t driver_object_type,
                              StringId annotation_cluster);

 private:
  enum class Cluster : size_t {
    kUnboundMemory = 0,
    kDriver,
    kStagingTransfer,
    kRayTracing,
    kIndirectGpuDriven,
    kComputeStorage,
    kUniformConstants,
    kGeometryMesh,
    kTransformFeedback,
    kGeneralBuffer,
    kTransientMemoryless,
    kStorageComputeImage,
    kDepthStencilTarget,
    kColorRenderTarget,
    kStaticTexture,
    kGeneralImage,
    kCount,
  };

  struct BindingKey {
    int32_t source;
    int64_t object_handle;

    bool operator==(const BindingKey& other) const {
      return source == other.source && object_handle == other.object_handle;
    }
  };

  struct BindingKeyHasher {
    size_t operator()(const BindingKey& k) const {
      return std::hash<int32_t>()(k.source) ^
             (std::hash<int64_t>()(k.object_handle) * 0x9e3779b97f4a7c15ULL);
    }
  };

  struct BlockState {
    int64_t size = 0;
    uint32_t mem_flags = 0;
    uint32_t memory_type = 0;
    bool live = false;
    int64_t unbound_bytes = 0;
  };

  struct BindingState {
    int64_t device_memory = 0;
    int64_t offset = 0;
    int64_t size = 0;
    uint32_t memory_type = 0;
    StringId cluster = kNullStringId;
  };

  struct DriverAllocState {
    int64_t size = 0;
    uint32_t allocation_scope = 0;
    StringId cluster = kNullStringId;
  };

  struct ProcessState {
    std::unordered_map<int64_t, BlockState> blocks;
    std::unordered_map<BindingKey, BindingState, BindingKeyHasher> bindings;
    std::unordered_map<int64_t, std::vector<BindingKey>> block_bindings;
    std::unordered_map<int64_t, DriverAllocState> driver_allocs;
    std::unordered_map<StringId, int64_t> app_usage_totals;
    std::unordered_map<StringId, int64_t> driver_usage_totals;
    std::unordered_map<uint32_t, int64_t> driver_scope_counters;
    std::unordered_map<uint32_t, int64_t> device_memory_alloc_counters;
    std::unordered_map<uint32_t, int64_t> device_memory_bind_counters;
  };

  using DirtyTotals = base::SmallVector<std::pair<StringId, int64_t>, 4>;

  StringId ClusterStringId(Cluster cluster) const {
    return cluster_strs_id_[static_cast<size_t>(cluster)];
  }
  static Cluster ClassifyBufferCluster(uint64_t usage_flags,
                                       uint32_t mem_flags);
  static Cluster ClassifyImageCluster(uint64_t usage_flags, uint32_t mem_flags);
  static void AttachBinding(ProcessState* proc,
                            const BindingKey& key,
                            const BindingState& state);
  static void DetachBinding(ProcessState* proc, const BindingKey& key);
  void ReleaseBlockBindings(UniquePid upid,
                            int64_t ts,
                            ProcessState* proc,
                            int64_t device_memory,
                            DirtyTotals* dirty_app_clusters);
  static int64_t CoveredBytes(const ProcessState& proc,
                              int64_t device_memory,
                              int64_t block_size);
  void RecomputeBlockUnbound(ProcessState* proc,
                             int64_t device_memory,
                             DirtyTotals* dirty_app_clusters);
  void UpdateDeviceMemoryAllocCounter(UniquePid upid,
                                      int64_t ts,
                                      ProcessState* proc,
                                      uint32_t memory_type,
                                      int64_t delta);
  void UpdateDeviceMemoryBindCounter(UniquePid upid,
                                     int64_t ts,
                                     ProcessState* proc,
                                     uint32_t memory_type,
                                     int64_t delta);
  void UpdateDriverScopeCounter(UniquePid upid,
                                int64_t ts,
                                ProcessState* proc,
                                uint32_t allocation_scope,
                                int64_t delta);
  StringId ProcessDeviceMemoryEvent(UniquePid upid,
                                    ProcessState* proc,
                                    const VulkanMemoryEvent::Decoder& event,
                                    DirtyTotals* dirty_app_totals);
  StringId ProcessResourceEvent(UniquePid upid,
                                ProcessState* proc,
                                const VulkanMemoryEvent::Decoder& event,
                                int64_t offset,
                                StringId annotation_cluster,
                                DirtyTotals* dirty_app_totals);
  StringId ProcessDriverEvent(UniquePid upid,
                              ProcessState* proc,
                              const VulkanMemoryEvent::Decoder& event,
                              int64_t driver_object_type,
                              StringId annotation_cluster,
                              DirtyTotals* dirty_driver_totals);

  TraceProcessorContext* const context_;

  std::vector<StringId> source_strs_id_;
  std::vector<StringId> operation_strs_id_;
  std::vector<StringId> scope_strs_id_;
  std::array<StringId, static_cast<size_t>(Cluster::kCount)> cluster_strs_id_;

  const StringId offset_key_id_;
  const StringId object_type_key_id_;
  const StringId cluster_key_id_;

  std::unordered_map<UniquePid, ProcessState> process_states_;
};

}  // namespace perfetto::trace_processor

#endif  // SRC_TRACE_PROCESSOR_IMPORTERS_PROTO_VULKAN_MEMORY_TRACKER_H_
