# Which groups of jobs .github/workflows/pipeline.yml runs alike at two commits (scripts/plan.sh's pipeline_same): the
# group's jobs, every job they need, at any depth, and all the file says for every job. Prints those groups' names, one
# a line. A group with a job it cannot find or follow is not among them; where it cannot read a file, it prints none and
# exits 1. The plan runs the jobs of each group not named.
#   ruby scripts/pipeline-closure.rb BASE HEAD NAME=JOB,JOB...
require "open3"
require "psych"

FILE = ".github/workflows/pipeline.yml"
# Not these: the workflow's name, and the jobs, compared one by one.
APART = %w[name jobs].freeze

# A node as nested arrays, each alias (a merge key's too) replaced by what it names. Scalars stay as written, plain or
# quoted: Ruby types them by YAML 1.1 (yes is true, 010 is 8), GitHub does not.
def tree(node, anchors)
  value =
    case node
    when Psych::Nodes::Alias then return anchors.fetch(node.anchor)
    when Psych::Nodes::Scalar then [:scalar, node.tag, node.plain, node.value]
    when Psych::Nodes::Sequence then [:list, node.tag, node.children.map { |n| tree(n, anchors) }]
    when Psych::Nodes::Mapping then [:map, node.tag, node.children.each_slice(2).map { |k, v| [tree(k, anchors), tree(v, anchors)] }]
    else raise "unexpected #{node.class}"
    end
  anchors[node.anchor] = value if node.anchor
  value
end

def fields(map)
  raise "not a mapping" unless map[0] == :map
  pairs = map[2].map { |key, value| [key.fetch(3), value] }
  # (a merge key could bring in or hide a name looked up here)
  raise "a key twice, or merged in" if pairs.map(&:first).uniq.size != pairs.size || pairs.any? { |key, _| key == "<<" }
  pairs.to_h
end

def names(needs)
  case needs[0]
  when :scalar then [needs[3]]
  when :list then needs[2].map { |n| n[0] == :scalar ? n[3] : raise("needs: not a name") }
  else raise "needs: not a name or a list"
  end
end

# What the file at the commit says for every job, and its jobs by name.
def read(commit)
  text, status = Open3.capture2("git", "show", "#{commit}:#{FILE}")
  raise "no #{FILE} at #{commit}" unless status.success?
  documents = Psych.parse_stream(text).children
  raise "not one document" unless documents.size == 1
  top = fields(tree(documents[0].root, {}))
  [top.reject { |key, _| APART.include?(key) }, fields(top.fetch("jobs"))]
end

def closure(jobs, roots)
  reached = {}
  queue = roots.dup
  while (name = queue.shift)
    next if reached.key?(name)
    reached[name] = jobs.fetch(name)
    needs = fields(reached[name])["needs"]
    queue.concat(names(needs)) if needs
  end
  reached
end

begin
  base, head, *groups = ARGV
  groups = groups.map do |group|
    name, jobs = group.split("=", 2)
    roots = jobs.to_s.split(",")
    raise "usage: pipeline-closure.rb BASE HEAD NAME=JOB,JOB..." if name.empty? || roots.empty?
    [name, roots]
  end
  raise "usage: pipeline-closure.rb BASE HEAD NAME=JOB,JOB..." if groups.empty?
  (base_top, base_jobs), (head_top, head_jobs) = read(base), read(head)
  exit 0 unless base_top == head_top
  same = groups.select do |name, roots|
    closure(base_jobs, roots) == closure(head_jobs, roots)
  rescue StandardError => e
    warn "pipeline-closure.rb: #{name}: #{e.message}"
    false
  end
  same.each { |name, _| puts name }
rescue StandardError => e
  warn "pipeline-closure.rb: #{e.message}"
  exit 1
end
